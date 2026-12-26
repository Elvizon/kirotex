// ============================================================================
//  MinMaxAI —— 主程序
//
//  功能：
//   1. OpenAI 兼容统一入口：/v1/chat/completions、/v1/embeddings、/v1/models
//   2. 渠道（Channel）：管理各家平台的 BaseURL + API Key + 模型列表
//   3. 密钥（Token）：统一 sk- 开头的密钥，可限定可用渠道
//   4. SSE 流式透传、按模型轮询路由、上游失败自动故障转移
//   5. 请求日志与 Token 用量统计
//   6. Web 管理后台（/，密码保护）
//
//  启动：node server.js
//  环境变量：PORT(默认3000) HOST(默认127.0.0.1) STORE(数据文件路径)
//           ADMIN_PASSWORD(设置/重置管理密码)
// ============================================================================
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { JsonStore, verifyPassword, hashPassword } from './lib/store.js';
import { PROVIDER_PRESETS, DEFAULT_PRICING } from './lib/providers.js';
import { buildHeaders, transformRequestBody, joinUpstreamUrl, extractUsage, extractFinishReason } from './lib/adapters.js';
import { maskPii } from './lib/mask.js';
import { normalizeReferencePricing, scaleMarketPrices, REFERENCE_PRICING_URL } from './lib/reference-pricing.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_ATTEMPTS = 3; // 同一请求最多尝试几个渠道
const TOKENS_PER_QUOTA = 100; // 计费口径：1 额度 = 100 tokens（学习演示用）
const YUAN_PER_QUOTA = 0.01; // 展示口径：1 额度 = 0.01 元（用户充值 1 元 = 100 额度）

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------
function json(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extraHeaders));
  res.end(body);
}

function openaiError(status, message, type, code) {
  return { error: { message, type: type || 'invalid_request_error', param: null, code: code || null } };
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > limit) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

// 根据上游地址选择 HTTP / HTTPS 传输模块（真实模型平台基本都是 HTTPS）
function upstreamTransport(url) {
  try {
    return new URL(url).protocol === 'https:' ? https : http;
  } catch {
    return http;
  }
}

// 模型厂商：优先取公开模型目录的归档信息，避免把上游渠道名称透给普通用户
let catalogVendorCache = null;
function catalogVendor(model) {
  if (!catalogVendorCache) {
    catalogVendorCache = new Map();
    try {
      const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'model-catalog.json'), 'utf8'));
      for (const item of catalog.models || []) {
        if (item && item.name) catalogVendorCache.set(item.name, item.vendor || '未分类');
      }
    } catch { /* 目录文件缺失时全部归为未分类 */ }
  }
  return catalogVendorCache.get(model) || '未分类';
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');
}

// ---------------------------------------------------------------------------
// 网关
// ---------------------------------------------------------------------------
export function createGateway(options = {}) {
  const storePath = options.storePath || path.join(__dirname, 'data', 'store.json');
  const store = new JsonStore(storePath);
  // 只有显式提供（env/参数）时才重置管理员密码；否则沿用已保存的密码。
  // 全新数据文件（首次启动）且未显式设置密码时，生成随机密码并在终端打印。
  const explicitAdminPassword = options.adminPassword || process.env.ADMIN_PASSWORD || null;
  const isFreshStore = !fs.existsSync(storePath);
  const freshRandomPassword = crypto.randomBytes(6).toString('base64url');
  const data = store.load(explicitAdminPassword || (isFreshStore ? freshRandomPassword : null));
  const initialPassword = explicitAdminPassword || (isFreshStore ? freshRandomPassword : null);

  // ---- 老数据文件平滑升级：补齐新字段 ----
  if (typeof data.meta.userQuota !== 'number') data.meta.userQuota = 20000;
  if (!data.meta.siteName || data.meta.siteName === 'AI 聚合中转站' || data.meta.siteName === 'MinMax AI') data.meta.siteName = 'MinMaxAI';
  data.pricing ||= {};
  data.redemptions ||= [];
  data.quotaLogs ||= [];
  data.policies ||= {}; // { [name]: { type, steps: [{model, weight}] } } 命名路由策略
  data.invites ||= []; // 邀请码：{ id, code, used, usedById, usedBy, usedAt, createdAt }
  data.rechargeRequests ||= []; // 用户充值申请：{ id, userId, amountYuan, quota, note, status, ... }
  data.settings ||= {};
  if (typeof data.settings.initialQuota !== 'number') data.settings.initialQuota = 1000; // 新用户初始额度
  data.marketConfig ||= {};
  if (!Number.isFinite(data.marketConfig.exchangeRate) || data.marketConfig.exchangeRate <= 0) data.marketConfig.exchangeRate = 6.7;
  if (!Number.isFinite(data.marketConfig.discount) || data.marketConfig.discount < 0) data.marketConfig.discount = 0.5;
  if (data.marketCatalog && !Array.isArray(data.marketCatalog.models)) data.marketCatalog = null;
  // 仓库内带一份公开参考价快照；管理员点击同步后以 data.marketCatalog 持久化结果为准。
  let referenceSnapshot = null;
  try {
    referenceSnapshot = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'market-prices.json'), 'utf8'));
  } catch { /* 首次启动或快照缺失时由管理员同步生成 */ }

  // ---- 多用户迁移：单管理员老数据 → admin 用户 ----
  if (!Array.isArray(data.users) || !data.users.length) {
    const adminPw = (data.meta.adminPassword && data.meta.adminPassword.hash)
      ? data.meta.adminPassword
      : hashPassword(crypto.randomBytes(6).toString('base64url'));
    data.users = [{
      id: 'u_admin',
      username: 'admin',
      passwordHash: adminPw,
      role: 'admin',
      quota: typeof data.meta.userQuota === 'number' ? data.meta.userQuota : 20000,
      disabled: false,
      createdAt: data.meta.createdAt || new Date().toISOString(),
    }];
    data.tokens.forEach((t) => {
      if (!t.userId) t.userId = 'u_admin';
    });
    data.quotaLogs.forEach((l) => {
      if (!l.userId) l.userId = 'u_admin';
    });
  }
  data.users.forEach((u) => {
    if (!u.passwordHash || !u.passwordHash.hash) {
      u.passwordHash = hashPassword(crypto.randomBytes(6).toString('base64url'));
    }
    if (typeof u.quota !== 'number') u.quota = data.settings.initialQuota;
    if (!u.role) u.role = 'user';
    if (typeof u.pendingApproval !== 'boolean') u.pendingApproval = false; // 开放注册账号需管理员确认后才可登录
    if (!Array.isArray(u.allowedChannelIds)) u.allowedChannelIds = []; // 空数组 = 全部资源
    if (!Array.isArray(u.allowedModels)) u.allowedModels = []; // 空数组 = 全部模型
    if (typeof u.marketRatio !== 'number' || !Number.isFinite(u.marketRatio) || u.marketRatio < 0) u.marketRatio = 1; // 模型广场客户专属倍率
  });
  // 邀请码关联到注册用户 id；清理已删除用户的邀请码使用记录（兼容旧的仅 usedBy 数据）
  const userIdByName = new Map(data.users.map((u) => [u.username, u.id]));
  data.invites.forEach((iv) => {
    if (iv.usedById === undefined) iv.usedById = null;
    if (iv.used && iv.usedBy && !iv.usedById) iv.usedById = userIdByName.get(iv.usedBy) || null;
  });
  data.invites = data.invites.filter((iv) => {
    if (!iv.used) return true;
    if (iv.usedById) return data.users.some((u) => u.id === iv.usedById);
    if (iv.usedBy) return false; // 旧记录找不到对应用户：视为已删除用户
    return true;
  });
  // 显式提供的 ADMIN_PASSWORD 重置 admin 用户密码
  if (explicitAdminPassword) {
    const admin = data.users.find((u) => u.username === 'admin') || data.users[0];
    if (admin) admin.passwordHash = hashPassword(explicitAdminPassword);
  }
  data.tokens.forEach((t) => {
    if (t.quotaLimit === undefined) t.quotaLimit = null; // 密钥额度上限（null=不限）
    if (!t.resetPeriod) t.resetPeriod = 'none'; // none|daily|weekly|monthly
    if (t.expiresAt === undefined) t.expiresAt = null; // ISO 时间，null=永不过期
    if (!t.usage) t.usage = null; // { periodStart, used }
    if (t.rpmLimit === undefined) t.rpmLimit = null; // 每分钟请求数上限
    if (t.tpmLimit === undefined) t.tpmLimit = null; // 每分钟 Token 数上限
    if (t.models === undefined) t.models = null; // 模型白名单（null=全部模型可用）
    if (!t.userId) t.userId = 'u_admin';
    // 经确认：令牌分组统一由用户授权（allowedChannelIds）控制，历史密钥的独立分组限制全部清除
    t.channelIds = [];
  });
  if (typeof data.counters.quotaUsed !== 'number') data.counters.quotaUsed = 0;
  // 渠道所属平台预设 id（用于控制台「资源管理」的平台筛选；历史数据默认为未分组）
  data.channels.forEach((c) => {
    if (c.provider === undefined) c.provider = '';
    if (c.upstreamBalance === undefined) c.upstreamBalance = null; // 手动校准的上游账户余额
    if (!c.upstreamCurrency) c.upstreamCurrency = 'USD';
    if (c.upstreamBalanceUpdatedAt === undefined) c.upstreamBalanceUpdatedAt = null;
    if (c.billing === undefined) c.billing = null; // 最近一次自动探测结果
    if (c.lastAuth === undefined) c.lastAuth = null; // 最近一次连通性/认证测试结果
    if (typeof c.allModels !== 'boolean') c.allModels = false; // 一次配置接入该上游全部模型
    if (!c.modelSource) c.modelSource = 'manual'; // manual | upstream | market
    if (c.modelsSyncedAt === undefined) c.modelsSyncedAt = null;
    if (c.modelsSyncError === undefined) c.modelsSyncError = null;
  });
  // 兼容旧授权：若用户显式勾选了“当时全部”的资源/模型，视为全部授权，新增资源/模型也自动可用
  {
    const allChannelIds = data.channels.map((c) => c.id);
    const allModelNames = [...new Set(data.channels.flatMap((c) => c.models || []))];
    data.users.forEach((u) => {
      if (u.allowedChannelIds.length && allChannelIds.length &&
          allChannelIds.every((id) => u.allowedChannelIds.includes(id))) u.allowedChannelIds = [];
      if (u.allowedModels.length && allModelNames.length &&
          allModelNames.every((m) => u.allowedModels.includes(m))) u.allowedModels = [];
    });
  }

  // 页面与静态资源按需读取：改完前端文件刷新即可生效，无需重启
  const sendHtml = (res, fileName) => {
    try {
      const html = fs.readFileSync(path.join(__dirname, 'public', fileName), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  };
  const STATIC_MIME = {
    '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
  };
  const sendStatic = (res, filePath, maxAge = 3600) => {
    try {
      const buf = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': maxAge > 0 ? 'public, max-age=' + maxAge : 'no-cache',
      });
      res.end(buf);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  };

  // ---- 计费：模型倍率 + 额度扣除 ----
  function getPricing(model) {
    const p = data.pricing[model];
    if (p && typeof p.inputRatio === 'number' && typeof p.outputRatio === 'number') {
      return { inputRatio: p.inputRatio, outputRatio: p.outputRatio, custom: true };
    }
    const marketEntry = getMarketEntry(model);
    if (marketEntry && marketEntry.billing === 'token' && marketEntry.usd &&
        Number.isFinite(marketEntry.usd.inputPerMillion) && Number.isFinite(marketEntry.usd.outputPerMillion)) {
      const multiplier = getMarketConfig().multiplier;
      return {
        inputRatio: marketEntry.usd.inputPerMillion * multiplier / 100,
        outputRatio: marketEntry.usd.outputPerMillion * multiplier / 100,
        custom: false, reference: true,
      };
    }
    const fallback = DEFAULT_PRICING[model] || { input: 1, output: 1 };
    return {
      inputRatio: fallback.input,
      outputRatio: fallback.output,
      custom: false,
    };
  }
  // 模型广场参考价全局费率：本站价 = 参考站公开美元价 × 汇率 × 折扣。
  function getMarketConfig() {
    const raw = data.marketConfig || {};
    const exchangeRate = Number(raw.exchangeRate);
    const discount = Number(raw.discount);
    const er = Number.isFinite(exchangeRate) && exchangeRate > 0 ? exchangeRate : 6.7;
    const dc = Number.isFinite(discount) && discount >= 0 ? discount : 0.5;
    return { exchangeRate: er, discount: dc, multiplier: Math.round(er * dc * 1e8) / 1e8 };
  }
  function getMarketCatalog() {
    const snapshot = referenceSnapshot;
    let catalog = data.marketCatalog && Array.isArray(data.marketCatalog.models) && data.marketCatalog.models.length
      ? data.marketCatalog
      : snapshot;
    if (!catalog || !Array.isArray(catalog.models) || catalog.schemaVersion >= 2) return catalog;
    // 兼容旧版已同步快照：补充供应商图标、可用令牌分组、标签、端点类型等展示元数据
    const extras = new Map(((snapshot && snapshot.models) || []).map((m) => [m.model, m]));
    return {
      ...catalog,
      schemaVersion: 2,
      vendors: catalog.vendors || (snapshot && snapshot.vendors) || [],
      groups: catalog.groups || (snapshot && snapshot.groups) || [],
      endpoints: catalog.endpoints || (snapshot && snapshot.endpoints) || {},
      models: catalog.models.map((m) => {
        const extra = extras.get(m.model);
        if (!extra) return { ...m, availableGroups: m.availableGroups || [], tags: m.tags || [] };
        return {
          ...m,
          vendorIcon: m.vendorIcon || extra.vendorIcon || '',
          availableGroups: m.availableGroups || extra.availableGroups || [],
          tags: m.tags || extra.tags || [],
          description: m.description || extra.description || '',
        };
      }),
    };
  }
  function getMarketEntry(model) {
    const catalog = getMarketCatalog();
    if (!catalog || !Array.isArray(catalog.models)) return null;
    return catalog.models.find((m) => m.model === model) || null;
  }
  function marketModelNames() {
    const catalog = getMarketCatalog();
    return [...new Set(((catalog && catalog.models) || []).map((m) => m.model).filter(Boolean))];
  }
  // “全部模型”资源：优先读取上游 /models；失败时由调用方使用模型广场清单兜底
  async function discoverUpstreamModels(channel) {
    const started = Date.now();
    const url = joinUpstreamUrl(channel.baseUrl, '/models');
    try {
      const response = await fetch(url, {
        headers: buildHeaders(channel, {}),
        signal: AbortSignal.timeout(8000),
      });
      const text = await response.text();
      let models = [];
      let validJson = false;
      try {
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.data) ? parsed.data : null);
        if (list) {
          validJson = true;
          models = [...new Set(list.map((m) => typeof m === 'string' ? m : (m && m.id)).filter(Boolean).map((m) => String(m).trim()).filter(Boolean))];
        }
      } catch { /* 非 JSON 响应按失败处理 */ }
      return {
        ok: response.ok && validJson, status: response.status, latencyMs: Date.now() - started, models,
        error: response.ok
          ? (validJson ? null : '上游返回的不是有效的模型列表，请检查 Base URL（通常以 /v1 结尾）')
          : 'HTTP ' + response.status,
      };
    } catch (err) {
      return { ok: false, status: 0, latencyMs: Date.now() - started, models: [], error: String(err && err.message ? err.message : err) };
    }
  }
  // 模型广场客户倍率：管理员为 1（标准价）；普通用户默认 1，可由管理员单独设置
  function getUserMarketRatio(user) {
    if (!user || user.role === 'admin') return 1;
    const ratio = Number(user.marketRatio);
    return Number.isFinite(ratio) && ratio >= 0 ? ratio : 1;
  }

  // ---- 用户级资源/模型授权 ----
  // 空数组表示不限制；管理员不受用户级授权限制
  function userAllowedChannel(owner, channel) {
    if (!owner || owner.role === 'admin') return true;
    const ids = Array.isArray(owner.allowedChannelIds) ? owner.allowedChannelIds : [];
    return ids.length === 0 || ids.includes(channel.id);
  }
  function userAllowedModel(owner, model) {
    if (!owner || owner.role === 'admin') return true;
    const names = Array.isArray(owner.allowedModels) ? owner.allowedModels : [];
    return names.length === 0 || names.includes(model);
  }
  // 普通用户可见的已授权资源（不含 Base URL / API Key / 上游余额）
  function authorizedResourcesFor(owner) {
    const restrict = !!owner && owner.role !== 'admin';
    return data.channels
      .filter((c) => c.enabled && (!restrict || userAllowedChannel(owner, c)))
      .map((c) => ({
        id: c.id,
        name: c.name,
        models: (c.models || []).filter((m) => !restrict || userAllowedModel(owner, m)),
      }))
      .filter((r) => r.models.length > 0);
  }
  // 校验普通用户创建/编辑密钥时选择的资源与模型是否在管理员授权范围内
  function validateTokenAccess(owner, channelIds, models) {
    if (!owner || owner.role === 'admin') return null;
    const allowedChannelIds = Array.isArray(owner.allowedChannelIds) ? owner.allowedChannelIds : [];
    if (channelIds.length && channelIds.some((id) => !data.channels.some((c) => c.id === id))) return '包含不存在的资源';
    if (channelIds.length && allowedChannelIds.length) {
      const badChannel = channelIds.find((id) => !allowedChannelIds.includes(id));
      if (badChannel) return '包含未授权的资源';
    }
    const allowedModels = Array.isArray(owner.allowedModels) ? owner.allowedModels : [];
    if (Array.isArray(models) && models.length && allowedModels.length) {
      const badModel = models.find((m) => !m.startsWith('policy/') && !allowedModels.includes(m));
      if (badModel) return `模型「${badModel}」未授权给当前账户`;
    }
    if (Array.isArray(models) && models.length && !allowedModels.length && allowedChannelIds.length) {
      const allowedSet = new Set(allowedChannelIds);
      const groupModels = new Set();
      for (const c of data.channels) {
        if (!c.enabled || !allowedSet.has(c.id)) continue;
        for (const m of c.models || []) groupModels.add(m);
      }
      const badModel = models.find((m) => !m.startsWith('policy/') && !groupModels.has(m));
      if (badModel) return `模型「${badModel}」不在当前账号已授权的令牌分组中`;
    }
    return null;
  }
  function visiblePoliciesFor(owner) {
    if (!owner || owner.role === 'admin') return data.policies || {};
    const out = {};
    for (const [name, policy] of Object.entries(data.policies || {})) {
      if ((policy.steps || []).every((step) => userAllowedModel(owner, step.model))) out[name] = policy;
    }
    return out;
  }

  // 已启用渠道的模型价格清单；传入用户时只返回该用户被授权的模型
  function listEnabledModels(owner = null) {
    const byModel = new Map();
    const restrict = !!owner && owner.role !== 'admin';
    for (const channel of data.channels) {
      if (!channel.enabled) continue;
      if (restrict && !userAllowedChannel(owner, channel)) continue;
      for (const model of channel.models || []) {
        if (restrict && !userAllowedModel(owner, model)) continue;
        if (byModel.has(model)) continue;
        const pr = getPricing(model);
        const reference = getMarketEntry(model);
        byModel.set(model, {
          model,
          vendor: reference && reference.vendor ? reference.vendor : catalogVendor(model),
          inputRatio: pr.inputRatio,
          outputRatio: pr.outputRatio,
          customPricing: pr.custom,
          pricingSource: pr.reference ? 'reference' : pr.custom ? 'custom' : 'default',
        });
      }
    }
    return [...byModel.values()].sort((a, b) => a.model.localeCompare(b.model));
  }

  // 自动探测上游账户金额：兼容标准 OpenAI billing 接口，探测失败时由管理员手动校准
  async function probeUpstreamBilling(channel) {
    const checkedAt = new Date().toISOString();
    const result = { checkedAt, ok: false, currency: 'USD', limit: null, usage: null, remaining: null, reliable: false, error: null };
    if (!channel || !channel.baseUrl || !channel.apiKey) {
      result.error = '缺少 Base URL 或 API Key';
      return result;
    }
    let origin;
    try { origin = new URL(channel.baseUrl).origin; } catch {
      result.error = 'Base URL 无效';
      return result;
    }
    const headers = buildHeaders(channel, {});
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const startDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
    const endDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const fetchJson = async (url) => {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
      const text = await r.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* 非 JSON */ }
      if (!r.ok) {
        const message = parsed && parsed.error && parsed.error.message ? String(parsed.error.message).slice(0, 140) : '';
        throw new Error(`HTTP ${r.status}${message ? ': ' + message : ''}`);
      }
      if (!parsed) throw new Error('上游返回不是 JSON');
      return parsed;
    };
    try {
      const [sub, usage] = await Promise.all([
        fetchJson(`${origin}/v1/dashboard/billing/subscription`),
        fetchJson(`${origin}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`),
      ]);
      const limit = Number(sub.hard_limit_usd ?? sub.soft_limit_usd ?? sub.system_hard_limit_usd);
      const used = Number(usage.total_usage);
      result.ok = true;
      if (Number.isFinite(limit)) result.limit = limit;
      if (Number.isFinite(used)) result.usage = used;
      if (Number.isFinite(limit) && Number.isFinite(used)) {
        result.remaining = Math.round((limit - used) * 1e6) / 1e6;
        // 部分中转站用超大数值占位，这种额度不能当作真实余额
        result.reliable = limit > 0 && limit < 1e7;
      }
      if (!result.reliable) result.error = '上游未返回可信余额，请手动校准';
    } catch (err) {
      result.error = String(err && err.message ? err.message : err).slice(0, 220);
    }
    return result;
  }

  function calcCost(model, promptTokens, completionTokens, marketRatio = 1) {
    const pr = getPricing(model);
    // 向上取整：任何有效请求至少消耗 1 额度
    return Math.ceil((promptTokens * pr.inputRatio * marketRatio + completionTokens * pr.outputRatio * marketRatio) / TOKENS_PER_QUOTA);
  }

  function deductQuota(model, promptTokens, completionTokens) {
    const cost = calcCost(model, promptTokens, completionTokens);
    store.mutate((d) => {
      d.meta.userQuota = Math.max(0, d.meta.userQuota - cost);
    });
    // 注意：今日消耗统计由 store.addLog 按 entry.cost 记账，这里不重复累加
    return cost;
  }

  // 每用户额度扣费：从密钥所属用户额度池扣除
  function deductUserQuota(userId, model, promptTokens, completionTokens) {
    const owner = data.users.find((u) => u.id === userId);
    const cost = calcCost(model, promptTokens, completionTokens, getUserMarketRatio(owner));
    store.mutate((d) => {
      const u = d.users.find((x) => x.id === userId);
      if (u) u.quota = Math.max(0, u.quota - cost);
      // 注意：今日消耗统计由 store.addLog 按 entry.cost 记账，这里不重复累加
    });
    return cost;
  }

  // ---- 每密钥 RPM/TPM 限流（内存滑动窗口，重启归零；学习版实现）----
  const rateWindows = new Map(); // tokenId -> { minute, req, tok }
  function checkRateLimit(token) {
    const now = Date.now();
    const minute = Math.floor(now / 60000);
    let w = rateWindows.get(token.id);
    if (!w || w.minute !== minute) {
      w = { minute, req: 0, tok: 0 };
      rateWindows.set(token.id, w);
    }
    const retryAfter = 60 - Math.floor((now % 60000) / 1000);
    if (token.rpmLimit != null && w.req >= token.rpmLimit) {
      return { source: 'rpm', limit: token.rpmLimit, retryAfter };
    }
    if (token.tpmLimit != null && w.tok >= token.tpmLimit) {
      return { source: 'tpm', limit: token.tpmLimit, retryAfter };
    }
    w.req += 1;
    return null;
  }
  function countRateTokens(tokenId, tokens) {
    const w = rateWindows.get(tokenId);
    if (w) w.tok += tokens;
  }

  function genCode() {
    const seg = () => crypto.randomBytes(3).toString('hex').toUpperCase();
    return `${seg()}-${seg()}-${seg()}`;
  }
  const normCode = (s) => String(s || '').toUpperCase().replace(/[-\s]/g, '');
  // HTTP 响应头只允许 ASCII：非 ASCII 值转义（中文渠道名场景）
  const headerSafe = (s) => (/^[\x20-\x7e]+$/.test(s) ? s : encodeURIComponent(s));

  // ---- 密钥限额：重置周期窗口内累计用量 ----
  function resetPeriodMs(p) {
    if (p === 'daily') return 24 * 3600 * 1000;
    if (p === 'weekly') return 7 * 24 * 3600 * 1000;
    if (p === 'monthly') return 30 * 24 * 3600 * 1000;
    return 0;
  }

  function getTokenUsage(token) {
    const now = Date.now();
    const windowMs = resetPeriodMs(token.resetPeriod);
    if (!windowMs) return { used: token.usage ? token.usage.used || 0 : 0, windowStart: 0 };
    if (!token.usage || !token.usage.periodStart || now - new Date(token.usage.periodStart).getTime() >= windowMs) {
      return { used: 0, windowStart: now };
    }
    return { used: token.usage.used || 0, windowStart: new Date(token.usage.periodStart).getTime() };
  }

  function addTokenUsage(token, cost) {
    const now = Date.now();
    const windowMs = resetPeriodMs(token.resetPeriod);
    store.mutate((d) => {
      const t = d.tokens.find((x) => x.id === token.id);
      if (!t) return;
      if (!windowMs) {
        t.usage = { periodStart: null, used: (t.usage ? t.usage.used : 0) + cost };
        return;
      }
      if (!t.usage || !t.usage.periodStart || now - new Date(t.usage.periodStart).getTime() >= windowMs) {
        t.usage = { periodStart: new Date().toISOString(), used: cost };
      } else {
        t.usage.used += cost;
      }
    });
  }

  // 近 7 日请求统计（供仪表盘图表）；可传入日志子集（按用户隔离）
  function buildDailyStats(logsList = data.logs) {
    const days = [];
    const now = new Date();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      days.push({
        key: `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`,
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        requests: 0, tokens: 0, errors: 0,
      });
    }
    for (const l of logsList) {
      const d = new Date(l.time);
      const day = days.find((x) => x.key === `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`);
      if (!day) continue;
      day.requests += 1;
      day.tokens += (l.promptTokens || 0) + (l.completionTokens || 0);
      if (!l.ok) day.errors += 1;
    }
    return days.map(({ label, requests, tokens, errors }) => ({ label, requests, tokens, errors }));
  }

  // 多维聚合（模型/渠道/密钥），供用量分析与 CSV；可传日志子集（按用户隔离）
  function buildUsageStats(logsList = data.logs) {
    const agg = { byModel: {}, byChannel: {}, byToken: {} };
    const bump = (map, key, l) => {
      if (!key) return;
      const e = map[key] || (map[key] = { key, requests: 0, tokens: 0, cost: 0, errors: 0, latencyTotal: 0 });
      e.requests += 1;
      e.tokens += (l.promptTokens || 0) + (l.completionTokens || 0);
      e.cost += l.cost || 0;
      if (!l.ok) e.errors += 1;
      if (l.latencyMs) e.latencyTotal += l.latencyMs;
    };
    for (const l of logsList) {
      bump(agg.byModel, l.model, l);
      bump(agg.byChannel, l.channelName, l);
      bump(agg.byToken, l.tokenName, l);
    }
    const fmt = (map) => Object.values(map)
      .map((e) => ({ ...e, avgLatency: e.requests ? Math.round(e.latencyTotal / e.requests) : 0 }))
      .sort((a, b) => b.cost - a.cost);
    return { byModel: fmt(agg.byModel), byChannel: fmt(agg.byChannel), byToken: fmt(agg.byToken) };
  }

  // 概览分析：按 7d / 30d / month 聚合每日、按模型/渠道/密钥的指标（费用、请求、Tokens、错误、耗时）
  function buildAnalytics(logsList = data.logs, range = '7d') {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let start;
    if (range === '30d') start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29);
    else if (range === 'month') start = new Date(today.getFullYear(), today.getMonth(), 1);
    else start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
    const pad2 = (n) => String(n).padStart(2, '0');
    const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const buckets = [];
    for (let t = new Date(start); t <= today; t.setDate(t.getDate() + 1)) {
      buckets.push({
        key: dayKey(t), label: `${t.getMonth() + 1}/${t.getDate()}`,
        requests: 0, tokens: 0, cost: 0, errors: 0, latencySum: 0, latencyCount: 0,
        byModel: {}, byChannel: {}, byToken: {},
      });
    }
    const bucketMap = new Map(buckets.map((b) => [b.key, b]));
    const zero = () => ({ requests: 0, tokens: 0, cost: 0, errors: 0, latencySum: 0, latencyCount: 0 });
    const add = (target, l) => {
      target.requests += 1;
      target.tokens += (l.promptTokens || 0) + (l.completionTokens || 0);
      target.cost += l.cost || 0;
      if (!l.ok) target.errors += 1;
      if (l.latencyMs) { target.latencySum += l.latencyMs; target.latencyCount += 1; }
    };
    const totals = zero();
    for (const l of logsList) {
      const t = new Date(l.time);
      if (Number.isNaN(t.getTime())) continue;
      const bucket = bucketMap.get(dayKey(t));
      if (!bucket) continue;
      add(totals, l);
      add(bucket, l);
      const dims = [['byModel', l.model || '未知'], ['byToken', l.tokenName || '未知']];
      if (l.channelName) dims.push(['byChannel', l.channelName]);
      for (const [field, name] of dims) {
        const map = bucket[field];
        const e = map[name] || (map[name] = zero());
        add(e, l);
      }
    }
    return { range, buckets, totals };
  }

  // 每模型轮询游标（内存态，重启归零）
  const rrCursor = new Map();
  function pickChannelCandidates(token, model) {
    const owner = data.users.find((u) => u.id === token.userId);
    const list = data.channels.filter(
      (c) =>
        c.enabled &&
        c.models.includes(model) &&
        (token.channelIds.length === 0 || token.channelIds.includes(c.id)) &&
        userAllowedChannel(owner, c) &&
        userAllowedModel(owner, model)
    );
    const idx = rrCursor.get(model) || 0;
    rrCursor.set(model, idx + 1);
    // 轮询起点打散：按游标旋转候选列表
    const rot = idx % Math.max(list.length, 1);
    return [...list.slice(rot), ...list.slice(0, rot)];
  }

  // 会话 Cookie：<用户名>.<过期时间戳>.<HMAC>，与用户绑定
  function makeSession(res, user) {
    const secret = data.meta.secret;
    const expiry = Date.now() + 1000 * 60 * 60 * 24; // 24 小时
    const payload = `${encodeURIComponent(user.username)}.${expiry}`;
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    res.setHeader('Set-Cookie', `gwsess=${payload}.${sig}; HttpOnly; SameSite=Lax; Path=/`);
  }

  function getSessionUser(req) {
    const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('gwsess='));
    if (!cookie) return null;
    const parts = cookie.slice('gwsess='.length).split('.');
    if (parts.length !== 3) return null; // 旧格式（无用户名），需重新登录
    const [usernameEnc, expiry, sig] = parts;
    if (!expiry || !sig || Date.now() > parseInt(expiry, 10)) return null;
    const expect = crypto.createHmac('sha256', data.meta.secret).update(`${usernameEnc}.${expiry}`).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expect, 'hex'))) return null;
    let username;
    try { username = decodeURIComponent(usernameEnc); } catch { return null; }
    return data.users.find((u) => u.username === username && !u.disabled && !u.pendingApproval) || null;
  }

  function getTokenFromRequest(req) {
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const key = bearer || req.headers['x-api-key'] || '';
    if (!key) return null;
    const t = data.tokens.find((x) => x.enabled && x.key === key);
    if (!t) return null;
    if (t.expiresAt && Date.now() > new Date(t.expiresAt).getTime()) return null; // 过期视为无效
    const owner = data.users.find((u) => u.id === t.userId);
    if (!owner || owner.disabled || owner.pendingApproval) return null; // 停用或待审核用户的密钥失效
    return t;
  }

  // 向单个上游渠道发起请求；返回 { upRes, isStream, started, controller } 或抛错
  function requestUpstream(channel, pathName, body, req, res) {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const payload = JSON.stringify(transformRequestBody(channel, body));
      const started = Date.now();
      const upstreamUrl = joinUpstreamUrl(channel.baseUrl, pathName);
      const upstreamReq = upstreamTransport(upstreamUrl).request(
        upstreamUrl,
        {
          method: 'POST',
          headers: buildHeaders(channel, body),
          signal: controller.signal,
        },
        (upRes) => {
          const isStream = Boolean(body.stream) && /text\/event-stream/i.test(upRes.headers['content-type'] || '');
          if (upRes.statusCode < 200 || upRes.statusCode >= 300) {
            let errRaw = '';
            upRes.on('data', (c) => {
              errRaw += c;
              if (errRaw.length > 64 * 1024) upRes.destroy();
            });
            upRes.on('end', () => {
              const err = new Error(`upstream ${upRes.statusCode}`);
              err.status = upRes.statusCode;
              err.body = errRaw;
              reject(err);
            });
            return;
          }
          // 注意：这里不能预先 once('data')，否则会提前把流切入 flowing 模式、
          // 抢走缓冲的首块数据，导致调用方挂上的 data/end 监听收不到任何事件。
          resolve({ upRes, isStream, started, controller });
        }
      );
      upstreamReq.on('error', (e) => reject(e));
      upstreamReq.setTimeout(10 * 60 * 1000, () => {
        controller.abort();
        reject(new Error('upstream timeout'));
      });
      upstreamReq.end(payload);

      // 客户端断开时中止上游请求，避免资源浪费。
      // 注意：必须监听 res 的 close（连接中断），而不是 req 的 close
      // （Node ≥16 中请求体读完就会触发 req 'close'，会误杀正在进行的流式响应）。
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
    });
  }

  // 在候选渠道列表上依次尝试（单个策略步骤内）；成功返回 true 并写响应，失败返回 false
  // opts.silentOnFail：中间步骤失败时不写客户端响应（由策略循环统一决定最终响应）
  async function proxyCandidates(req, res, token, model, candidates, plan, pathName, body, attempts, opts = {}) {
    let lastErr = null;
    const tokenOwner = data.users.find((u) => u.id === token.userId);
    const exposeProvider = Boolean(tokenOwner && tokenOwner.role === 'admin');
    for (let i = 0; i < Math.min(candidates.length, MAX_ATTEMPTS); i++) {
      const channel = candidates[i];
      const started = Date.now();
      attempts.n += 1;
      const reqPreview = maskPii(JSON.stringify(body));
      try {
        const { upRes, isStream, controller, started } = await requestUpstream(channel, pathName, body, req, res);
        let ttftMs = null; // 首个数据块到达时记录 TTFT
        // 服务透出：告诉客户端最终由哪个渠道服务、共尝试几次（仿 x-edenai-metadata）
        const servedHeaders = {
          'X-Gateway-Attempts': String(attempts.n),
        };
        if (exposeProvider) servedHeaders['X-Provider-Served'] = headerSafe(channel.name);
        if (plan.name) servedHeaders['X-Gateway-Policy'] = plan.name;
        if (isStream) {
          res.writeHead(200, Object.assign({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          }, servedHeaders));
          let raw = '';
          upRes.on('data', (chunk) => {
            if (ttftMs === null) ttftMs = Date.now() - started;
            raw += chunk;
            res.write(chunk);
          });
          upRes.on('end', () => {
            res.end();
            const usage = extractUsage(raw);
            const cost = deductUserQuota(token.userId, model, usage.promptTokens, usage.completionTokens);
            addTokenUsage(token, cost);
            countRateTokens(token.id, usage.promptTokens + usage.completionTokens);
            store.addLog({
              time: new Date().toISOString(), model, stream: true, ok: true, status: 200,
              channelId: channel.id, channelName: channel.name, tokenId: token.id, tokenName: token.name,
              latencyMs: Date.now() - started, ttftMs, finishReason: extractFinishReason(raw),
              attempts: attempts.n, policy: plan.name || null,
              reqPreview, resPreview: maskPii(raw),
              ...usage, cost, error: null,
            });
          });
          upRes.on('error', () => {
            controller.abort();
            if (!res.writableEnded) res.end();
          });
          return true;
        }
        // 非流式：整体收集后透传
        let raw = '';
        upRes.on('data', (c) => {
          if (ttftMs === null) ttftMs = Date.now() - started;
          raw += c;
          if (raw.length > 32 * 1024 * 1024) controller.abort();
        });
        upRes.on('end', () => {
          const usage = extractUsage(raw);
          const cost = deductUserQuota(token.userId, model, usage.promptTokens, usage.completionTokens);
          addTokenUsage(token, cost);
          countRateTokens(token.id, usage.promptTokens + usage.completionTokens);
          res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, servedHeaders));
          res.end(raw);
          store.addLog({
            time: new Date().toISOString(), model, stream: false, ok: true, status: 200,
            channelId: channel.id, channelName: channel.name, tokenId: token.id, tokenName: token.name,
            latencyMs: Date.now() - started, ttftMs, finishReason: extractFinishReason(raw),
            attempts: attempts.n, policy: plan.name || null,
            reqPreview, resPreview: maskPii(raw),
            ...usage, cost, error: null,
          });
        });
        return true;
      } catch (err) {
        const msg = String(err.message);
        lastErr = err;
        store.addLog({
          time: new Date().toISOString(), model, stream: Boolean(body.stream), ok: false,
          status: err.status || 0,
          channelId: channel.id, channelName: channel.name, tokenId: token.id, tokenName: token.name,
          latencyMs: Date.now() - started, ttftMs: null, finishReason: null,
          attempts: attempts.n, policy: plan.name || null,
          reqPreview, resPreview: null,
          promptTokens: 0, completionTokens: 0, cost: 0,
          error: msg.slice(0, 300),
        });
      }
    }
    const status = lastErr && lastErr.status ? lastErr.status : 502;
    let upstreamBody = null;
    try {
      upstreamBody = lastErr && lastErr.body ? JSON.parse(lastErr.body) : null;
    } catch { /* 忽略 */ }
    if (!opts.silentOnFail) {
      json(res, status, upstreamBody || openaiError(status, '所有可用渠道均调用失败', 'api_error'));
    }
    return false;
  }

  // 按请求计划转发：direct 直接走渠道路由；policy 依次执行策略步骤（failover/加权）
  async function proxyWithPlan(req, res, token, model, plan, pathName, body) {
    const attempts = { n: 0 };
    if (plan.type === 'direct') {
      const candidates = pickChannelCandidates(token, model);
      await proxyCandidates(req, res, token, model, candidates, plan, pathName, body, attempts);
      return;
    }
    // 路由策略：步骤 = 有序/加权模型列表
    const policy = plan.policy;
    let steps = policy.steps.slice();
    const owner = data.users.find((u) => u.id === token.userId);
    if (owner && owner.role !== 'admin') {
      steps = steps.filter((step) => userAllowedModel(owner, step.model));
      if (!steps.length) {
        return json(res, 403, openaiError(403, `当前账户未被授权访问路由策略「${plan.name}」中的任何模型`, 'permission_error', 'model_not_allowed'));
      }
    }
    if (policy.type === 'weighted') {
      const total = steps.reduce((s, x) => s + (x.weight || 1), 0);
      let r = Math.random() * total;
      let idx = 0;
      for (let i = 0; i < steps.length; i++) {
        r -= steps[i].weight || 1;
        if (r <= 0) { idx = i; break; }
      }
      steps = steps.slice(idx).concat(steps.slice(0, idx));
    }
    for (const step of steps) {
      const candidates = pickChannelCandidates(token, step.model);
      if (!candidates.length) {
        store.addLog({
          time: new Date().toISOString(), model: step.model, stream: Boolean(body.stream), ok: false,
          status: 0, channelId: '', channelName: '', tokenId: token.id, tokenName: token.name,
          latencyMs: 0, ttftMs: null, finishReason: null, attempts: attempts.n + 1,
          policy: plan.name, reqPreview: maskPii(JSON.stringify(body)), resPreview: null,
          promptTokens: 0, completionTokens: 0, cost: 0,
          error: `策略步骤模型「${step.model}」无可用渠道`,
        });
        continue;
      }
      // 关键：把请求的 model 重写为步骤实际模型，上游才会按真实模型服务
      const stepBody = Object.assign({}, body, { model: step.model });
      const ok = await proxyCandidates(req, res, token, step.model, candidates, plan, pathName, stepBody, attempts, { silentOnFail: true });
      if (ok) return;
    }
    json(res, 502, openaiError(502, `路由策略「${plan.name}」所有步骤均失败`, 'api_error'));
  }

  // -------------------------------------------------------------------------
  // HTTP 路由
  // -------------------------------------------------------------------------
  async function handle(req, res) {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    // --- 健康检查 / 主页 / 静态 ---
    if (req.method === 'GET' && p === '/healthz') return json(res, 200, { ok: true });
    // 公开落地首页
    if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/home')) return sendHtml(res, 'home.html');
    // 管理控制台
    if (req.method === 'GET' && p === '/console') return sendHtml(res, 'index.html');
    // 公开模型目录页
    if (req.method === 'GET' && p === '/models') return sendHtml(res, 'models.html');
    // 模型广场（独立页面）
    if (req.method === 'GET' && (p === '/pricing' || p === '/pricing.html')) return sendHtml(res, 'pricing.html');
    // 公开服务状态页（借鉴 RelaySwitch 的状态页 / 每日检测）
    if (req.method === 'GET' && p === '/status') return sendHtml(res, 'status.html');
    // 公共设计系统样式
    if (req.method === 'GET' && p === '/app.css') return sendStatic(res, path.join(__dirname, 'public', 'app.css'), 0);
    if (req.method === 'GET' && p === '/console.css') return sendStatic(res, path.join(__dirname, 'public', 'console.css'), 0);
    // 自托管字体（Geist / Geist Mono / Sora，文件名白名单）
    if (req.method === 'GET' && p.startsWith('/fonts/')) {
      const name = path.basename(decodeURIComponent(p));
      if (!/^[a-zA-Z0-9._-]+\.(woff2|woff)$/.test(name)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Bad Request');
      }
      return sendStatic(res, path.join(__dirname, 'public', 'fonts', name), 86400);
    }
    // 模型平台品牌 Logo（DeepSeek / 混元 / 通义千问 / Kimi / 智谱 / 硅基流动 / OpenRouter / Ollama / 自定义）
    if (req.method === 'GET' && p.startsWith('/brands/')) {
      const name = path.basename(decodeURIComponent(p));
      if (!/^[a-zA-Z0-9._-]+\.(svg|png|ico|webp)$/.test(name)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Bad Request');
      }
      return sendStatic(res, path.join(__dirname, 'public', 'brands', name), 86400);
    }
    // 站点图标与 Logo（蓝色对话气泡 + 白色闪电）
    if (req.method === 'GET' && ['/favicon.ico', '/favicon.png', '/apple-touch-icon.png', '/logo.png'].includes(p)) {
      return sendStatic(res, path.join(__dirname, 'public', p.slice(1)), 86400);
    }

    // --- 公开站点信息（供落地页使用，不含任何密钥）---
    if (req.method === 'GET' && p === '/api/public/site') {
      const models = listEnabledModels();
      const totalLogs = data.logs.length;
      const okLogs = data.logs.filter((l) => l.ok).length;
      return json(res, 200, {
        siteName: data.meta.siteName,
        baseUrl: `http://${req.headers.host}`,
        stats: {
          channels: data.channels.filter((c) => c.enabled).length,
          models: models.length,
          policies: Object.keys(data.policies).length,
          requestsToday: data.counters.requests,
          tokensToday: data.counters.promptTokens + data.counters.completionTokens,
          successRate: totalLogs ? Math.round((okLogs / totalLogs) * 1000) / 10 : 100,
        },
        models,
      });
    }

    // --- 模型广场：公开标准价；登录后按当前用户的授权范围与模型广场倍率返回 ---
    if (req.method === 'GET' && p === '/api/public/pricing') {
      const viewer = getSessionUser(req);
      const marketRatio = getUserMarketRatio(viewer);
      const models = listEnabledModels(viewer).map((m) => ({
        ...m,
        marketRatio,
        baseInputRatio: m.inputRatio,
        baseOutputRatio: m.outputRatio,
        inputRatio: m.inputRatio * marketRatio,
        outputRatio: m.outputRatio * marketRatio,
        effectiveInputRatio: m.inputRatio * marketRatio,
        effectiveOutputRatio: m.outputRatio * marketRatio,
        baseInputPriceYuan: m.inputRatio * 100,
        baseOutputPriceYuan: m.outputRatio * 100,
        inputPriceYuan: m.inputRatio * marketRatio * 100,
        outputPriceYuan: m.outputRatio * marketRatio * 100,
        inputQuotaPerMillion: Math.round(m.inputRatio * marketRatio * 10000),
        outputQuotaPerMillion: Math.round(m.outputRatio * marketRatio * 10000),
      }));
      return json(res, 200, {
        siteName: data.meta.siteName,
        loggedIn: Boolean(viewer),
        viewer: viewer ? { username: viewer.username, role: viewer.role } : null,
        marketRatio,
        isStandardPrice: marketRatio === 1,
        yuanPerQuota: YUAN_PER_QUOTA,
        models,
        updatedAt: new Date().toISOString(),
      });
    }

    // --- 模型广场参考价（全部供应商视图，USD）× 汇率 × 折扣 → 本站人民币价 ---
    if (req.method === 'GET' && p === '/api/public/market-prices') {
      const viewer = getSessionUser(req);
      const config = getMarketConfig();
      const customerRatio = getUserMarketRatio(viewer);
      const effectiveMultiplier = Math.round(config.multiplier * customerRatio * 1e8) / 1e8;
      const catalog = getMarketCatalog();
      const enabledModels = new Set(listEnabledModels(viewer).map((m) => m.model));
      const models = ((catalog && catalog.models) || []).map((entry) => {
        const { groupRatio, ...publicEntry } = entry; // 参考站分组折扣属于内部定价信息
        return {
          ...publicEntry,
          availableInGateway: enabledModels.has(entry.model),
          cny: scaleMarketPrices(entry.usd, effectiveMultiplier),
        };
      });
      return json(res, 200, {
        siteName: data.meta.siteName,
        loggedIn: Boolean(viewer),
        viewer: viewer ? { username: viewer.username, role: viewer.role } : null,
        config: { multiplier: config.multiplier },
        customerRatio,
        effectiveMultiplier,
        source: catalog ? catalog.source : 'https://tokenshengsheng.com/pricing',
        fetchedAt: catalog ? catalog.fetchedAt : null,
        pricingVersion: catalog ? catalog.pricingVersion : null,
        vendors: catalog && Array.isArray(catalog.vendors) ? catalog.vendors : [],
        groups: catalog && Array.isArray(catalog.groups) ? catalog.groups : [],
        endpoints: catalog && catalog.endpoints ? catalog.endpoints : {},
        models,
        updatedAt: new Date().toISOString(),
      });
    }

    // --- 公开模型目录（静态收录，不含价格）---
    if (req.method === 'GET' && p === '/api/public/model-catalog') {
      return sendStatic(res, path.join(__dirname, 'public', 'model-catalog.json'), 0);
    }

    // --- 公开服务状态（借鉴 RelaySwitch 的公开状态页/每日检测，供首页与 /status 展示）---
    if (req.method === 'GET' && p === '/api/public/status') {
      const totalChannels = data.channels.length;
      const enabledChannels = data.channels.filter((c) => c.enabled);
      const modelSet = new Set();
      const providerSet = new Set();
      for (const c of enabledChannels) {
        providerSet.add(c.type || 'custom');
        for (const m of c.models) modelSet.add(m);
      }
      const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
      const last24h = data.logs.filter((l) => {
        const t = new Date(l.time).getTime();
        return Number.isFinite(t) && t >= dayAgo;
      });
      const errors24h = last24h.filter((l) => !l.ok).length;
      const successRate = last24h.length ? Math.round(((last24h.length - errors24h) / last24h.length) * 1000) / 10 : null;
      return json(res, 200, {
        updatedAt: new Date().toISOString(),
        siteName: data.meta.siteName,
        channels: { total: totalChannels, enabled: enabledChannels.length, disabled: totalChannels - enabledChannels.length },
        models: modelSet.size,
        providers: providerSet.size,
        last24h: { requests: last24h.length, errors: errors24h, successRate },
        status: enabledChannels.length === 0 ? 'no_channels' : (successRate != null && successRate < 90 ? 'degraded' : 'operational'),
        note: '渠道连通性可到控制台「渠道管理」逐个测试；本网关为自托管学习版，检测结果以本地配置为准。',
      });
    }

    // --- 公开认证接口（开放注册 + 管理员审核；邀请码注册可跳过审核）---
    if (req.method === 'GET' && p === '/api/auth/config') {
      return json(res, 200, {
        siteName: data.meta.siteName,
        registrationMode: 'open',
        allowRegister: true,
        requireApproval: true,
      });
    }
    if (req.method === 'POST' && p === '/api/auth/register') {
      let body;
      try {
        body = JSON.parse((await readBody(req, 64 * 1024)) || '{}');
      } catch {
        return json(res, 400, { error: '非法 JSON' });
      }
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const inviteCode = normCode(body.inviteCode);
      if (!/^[a-zA-Z0-9_-]{2,24}$/.test(username)) return json(res, 400, { error: '用户名只允许字母/数字/下划线/连字符，2-24 位' });
      if (password.length < 6) return json(res, 400, { error: '密码至少 6 位' });
      if (data.users.some((u) => u.username === username)) return json(res, 400, { error: '用户名已存在' });
      let invite = null;
      if (inviteCode) {
        invite = data.invites.find((x) => !x.used && normCode(x.code) === inviteCode) || null;
        if (!invite) return json(res, 400, { error: '邀请码无效或已被使用' });
      }
      const item = {
        id: JsonStore.genId('u'), username,
        passwordHash: hashPassword(password),
        role: 'user', quota: data.settings.initialQuota,
        disabled: false, createdAt: new Date().toISOString(),
        pendingApproval: !invite, // 无邀请码注册需管理员审核
        allowedChannelIds: [], allowedModels: [], marketRatio: 1,
      };
      store.mutate((d) => {
        d.users.push(item);
        if (invite) {
          const iv = d.invites.find((x) => x.id === invite.id);
          iv.used = true;
          iv.usedAt = new Date().toISOString();
          iv.usedBy = username;
          iv.usedById = item.id;
        }
      });
      if (!invite) {
        return json(res, 200, {
          ok: true, username: item.username, role: item.role, quota: item.quota,
          pendingApproval: true, message: '注册成功，等待管理员审核后即可登录',
        });
      }
      makeSession(res, item);
      return json(res, 200, { ok: true, username: item.username, role: item.role, quota: item.quota, pendingApproval: false });
    }

    // --- 管理后台 API（Cookie 会话保护）---
    if (p.startsWith('/admin/api/')) return handleAdmin(req, res, p);

    // --- OpenAI 兼容 API ---
    if (req.method === 'GET' && p === '/v1/models') {
      const token = getTokenFromRequest(req);
      if (!token) return json(res, 401, openaiError(401, '无效或已过期的 API Key', 'invalid_request_error', 'invalid_api_key'));
      const owner = data.users.find((u) => u.id === token.userId);
      const models = new Set();
      for (const c of data.channels) {
        if (!c.enabled) continue;
        if (token.channelIds.length && !token.channelIds.includes(c.id)) continue;
        if (!userAllowedChannel(owner, c)) continue;
        c.models.forEach((m) => {
          if (!userAllowedModel(owner, m)) return;
          if (Array.isArray(token.models) && token.models.length && !token.models.includes(m)) return;
          models.add(m);
        });
      }
      // 路由策略以 policy/<name> 形式暴露为可调用模型名
      for (const name of Object.keys(visiblePoliciesFor(owner))) models.add('policy/' + name);
      const list = [...models].sort().map((id) => ({ id, object: 'model', created: 0, owned_by: 'ai-gateway' }));
      return json(res, 200, { object: 'list', data: list });
    }

    if (req.method === 'POST' && (p === '/v1/chat/completions' || p === '/v1/embeddings')) {
      const token = getTokenFromRequest(req);
      if (!token) return json(res, 401, openaiError(401, '无效或已过期的 API Key', 'invalid_request_error', 'invalid_api_key'));
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (err) {
        return json(res, 400, openaiError(400, '请求体不是合法 JSON: ' + err.message));
      }
      const model = body.model;
      if (!model || typeof model !== 'string') {
        return json(res, 400, openaiError(400, '缺少 model 字段', 'invalid_request_error', 'model_missing'));
      }

      // 密钥模型白名单（借鉴 RelaySwitch「每密钥模型白名单」；空=全部模型可用）
      if (Array.isArray(token.models) && token.models.length && !model.startsWith('policy/') && !token.models.includes(model)) {
        return json(res, 403, openaiError(403, `当前密钥未授权访问模型「${model}」，请调整密钥的模型白名单`, 'permission_error', 'model_not_allowed'));
      }
      const owner = data.users.find((u) => u.id === token.userId);
      // 用户级模型授权（管理员不受限制）
      if (owner && !model.startsWith('policy/') && !userAllowedModel(owner, model)) {
        return json(res, 403, openaiError(403, `当前账户未被授权访问模型「${model}」`, 'permission_error', 'model_not_allowed'));
      }

      // 密钥级限额/过期检查（结构化错误，附 limit_source 与充值引导）
      if (token.expiresAt && Date.now() > new Date(token.expiresAt).getTime()) {
        return json(res, 401, openaiError(401, '密钥已过期，请在后台更新过期时间或重新创建密钥', 'invalid_request_error', 'token_expired'));
      }
      const tUsage = getTokenUsage(token);
      if (token.quotaLimit != null && tUsage.used >= token.quotaLimit) {
        const resetAt = tUsage.windowStart ? new Date(tUsage.windowStart + resetPeriodMs(token.resetPeriod)).toISOString() : null;
        return json(res, 429, {
          error: {
            message: `密钥额度已用尽（${tUsage.used}/${token.quotaLimit}），${resetAt ? '将于 ' + resetAt.slice(0, 16).replace('T', ' ') + ' UTC 重置' : '请提高上限或新建密钥'}`,
            type: 'insufficient_quota', param: null, code: 'token_quota_exceeded',
            metadata: { limit_source: 'token_quota', limit: token.quotaLimit, remaining: 0, reset_at: resetAt },
          },
        });
      }

      // 解析请求计划：direct 直连模型 / policy 路由策略
      let plan;
      if (model.startsWith('policy/')) {
        const name = model.slice('policy/'.length);
        const policy = data.policies[name];
        if (!policy) {
          return json(res, 404, openaiError(404, `路由策略「${name}」不存在，请在控制台「路由策略」页创建`, 'invalid_request_error', 'model_not_found'));
        }
        plan = { type: 'policy', name, policy };
      } else {
        const candidates = pickChannelCandidates(token, model);
        if (!candidates.length) {
          return json(
            res, 404,
            openaiError(404, `没有可用渠道提供模型「${model}」，请检查渠道配置或模型名`, 'invalid_request_error', 'model_not_found')
          );
        }
        plan = { type: 'direct', name: null };
      }

      // RPM/TPM 限流（内存滑动窗口）
      const rateHit = checkRateLimit(token);
      if (rateHit) {
        res.setHeader('Retry-After', String(rateHit.retryAfter));
        return json(res, 429, {
          error: {
            message: `触发 ${rateHit.source.toUpperCase()} 限流（上限 ${rateHit.limit}/分钟），请稍后重试`,
            type: 'rate_limit_exceeded', param: null, code: 'rate_limit_exceeded',
            metadata: { limit_source: rateHit.source, limit: rateHit.limit, retry_after: rateHit.retryAfter },
          },
        });
      }

      // 用户额度预检：按密钥所属用户的额度池判断，不足直接拒绝
      if (!owner || owner.quota <= 0) {
        return json(res, 402, {
          error: {
            message: `用户「${owner ? owner.username : '未知'}」额度不足，请使用兑换码充值`,
            type: 'insufficient_quota', param: null, code: 'insufficient_quota',
            metadata: { limit_source: 'user_quota', remaining: 0, username: owner ? owner.username : null, recharge_hint: true },
          },
        });
      }
      // 上游 baseUrl 已含 /v1，这里只转发子路径（/chat/completions、/embeddings）
      return proxyWithPlan(req, res, token, model, plan, p.slice('/v1'.length), body);
    }

    if (p.startsWith('/v1/')) return json(res, 404, openaiError(404, `网关不支持的接口: ${p}`, 'invalid_request_error', 'route_not_found'));
    return json(res, 404, openaiError(404, 'Not Found'));
  }

  // -------------------------------------------------------------------------
  // 管理 API
  // -------------------------------------------------------------------------
  async function handleAdmin(req, res, p) {
    const readJson = async () => {
      try {
        return JSON.parse((await readBody(req, 4 * 1024 * 1024)) || '{}');
      } catch {
        return null;
      }
    };

    if (p === '/admin/api/login' && req.method === 'POST') {
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const username = String(body.username || 'admin').trim();
      const u = data.users.find((x) => x.username === username);
      if (!u || !verifyPassword(body.password, u.passwordHash.salt, u.passwordHash.hash)) {
        return json(res, 401, { error: '用户名或密码错误' });
      }
      if (u.pendingApproval) return json(res, 403, { error: '该账号尚未通过管理员审核，请稍后再试' });
      if (u.disabled) return json(res, 403, { error: '该账号已被停用' });
      makeSession(res, u);
      return json(res, 200, { ok: true, username: u.username, role: u.role, quota: u.quota });
    }

    const user = getSessionUser(req);
    if (!user) return json(res, 401, { error: '未登录或会话已过期' });
    const isAdminUser = user.role === 'admin';
    const needAdmin = () => {
      if (isAdminUser) return true;
      json(res, 403, { error: '需要管理员权限' });
      return false;
    };
    const userTokenIds = new Set(data.tokens.filter((t) => t.userId === user.id).map((t) => t.id));
    const scopeLogs = () => (isAdminUser ? data.logs : data.logs.filter((l) => userTokenIds.has(l.tokenId)));
    // 访问密钥按账号隔离：管理员也只看到自己创建的密钥，不能看到普通用户的访问密钥
    const scopeTokens = () => data.tokens.filter((t) => t.userId === user.id);

    if (p === '/admin/api/analytics' && req.method === 'GET') {
      const requested = new URL(req.url, 'http://127.0.0.1').searchParams.get('range');
      const range = ['7d', '30d', 'month'].includes(requested) ? requested : '7d';
      const logs = scopeLogs();
      return json(res, 200, buildAnalytics(logs, range));
    }

    if (p === '/admin/api/overview' && req.method === 'GET') {
      const tokens = scopeTokens();
      const logs = scopeLogs();
      const tokenStats = tokens.map((t) => {
        let requests = 0, tokensUsed = 0, quotaUsed = 0;
        for (const l of logs) {
          if (l.tokenId !== t.id) continue;
          requests += 1;
          tokensUsed += (l.promptTokens || 0) + (l.completionTokens || 0);
          quotaUsed += l.cost || 0;
        }
        const tUsage = getTokenUsage(t);
        return {
          id: t.id, requests, tokensUsed, quotaUsed,
          limitUsed: tUsage.used, quotaLimit: t.quotaLimit,
          resetPeriod: t.resetPeriod, expiresAt: t.expiresAt,
          expired: Boolean(t.expiresAt && Date.now() > new Date(t.expiresAt).getTime()),
        };
      });
      // 今日消耗：按用户自己的日志聚合（跨用户不串账）
      const todayKey = new Date().toISOString().slice(0, 10);
      let userQuotaUsedToday = 0;
      for (const l of logs) {
        if (l.time.slice(0, 10) === todayKey) userQuotaUsedToday += l.cost || 0;
      }
      const marketConfigNow = getMarketConfig();
      const marketCatalogNow = getMarketCatalog();
      const marketSummary = {
        multiplier: marketConfigNow.multiplier,
        count: ((marketCatalogNow && marketCatalogNow.models) || []).length,
        fetchedAt: marketCatalogNow ? marketCatalogNow.fetchedAt : null,
        pricingVersion: marketCatalogNow ? marketCatalogNow.pricingVersion : null,
        source: marketCatalogNow ? marketCatalogNow.source : null,
      };
      // 汇率、折扣属于内部定价信息，仅管理员控制台下发
      if (isAdminUser) {
        marketSummary.exchangeRate = marketConfigNow.exchangeRate;
        marketSummary.discount = marketConfigNow.discount;
      }
      const marketCatalogForClient = {
        schemaVersion: marketCatalogNow ? (marketCatalogNow.schemaVersion || 0) : 0,
        fetchedAt: marketCatalogNow ? marketCatalogNow.fetchedAt : null,
        groups: marketCatalogNow && Array.isArray(marketCatalogNow.groups) ? marketCatalogNow.groups : [],
        endpoints: marketCatalogNow && marketCatalogNow.endpoints ? marketCatalogNow.endpoints : {},
        vendors: marketCatalogNow && Array.isArray(marketCatalogNow.vendors) ? marketCatalogNow.vendors : [],
        models: ((marketCatalogNow && marketCatalogNow.models) || []).map(({ groupRatio, ...model }) => model),
      };
      return json(res, 200, {
        me: {
          id: user.id, username: user.username, role: user.role, quota: user.quota, disabled: user.disabled, createdAt: user.createdAt,
          allowedChannelIds: user.allowedChannelIds || [], allowedModels: user.allowedModels || [],
          marketRatio: getUserMarketRatio(user),
        },
        channels: isAdminUser ? data.channels.map((c) => ({ ...c, apiKey: JsonStore.maskSecret(c.apiKey) })) : undefined,
        resources: isAdminUser ? undefined : authorizedResourcesFor(user),
        models: listEnabledModels(user),
        tokens: tokens.map((t) => ({ ...t, key: JsonStore.maskSecret(t.key) })),
        logs: logs.slice(0, 200),
        counters: isAdminUser ? data.counters : null,
        presets: PROVIDER_PRESETS,
        siteName: data.meta.siteName,
        quota: user.quota,
        quotaUsedToday: isAdminUser ? data.counters.quotaUsed || 0 : userQuotaUsedToday,
        yuanPerQuota: YUAN_PER_QUOTA,
        pricing: data.pricing,
        market: marketSummary,
        marketCatalog: marketCatalogForClient,
        defaultPricing: DEFAULT_PRICING,
        redemptions: isAdminUser ? data.redemptions : [],
        quotaLogs: (isAdminUser ? data.quotaLogs : data.quotaLogs.filter((l) => l.userId === user.id)).slice(0, 100),
        dailyStats: buildDailyStats(logs),
        tokenStats,
        policies: visiblePoliciesFor(user),
        users: isAdminUser ? data.users.map((u) => ({
          id: u.id, username: u.username, role: u.role, quota: u.quota, disabled: u.disabled, createdAt: u.createdAt,
          pendingApproval: Boolean(u.pendingApproval),
          tokenCount: data.tokens.filter((t) => t.userId === u.id).length,
          allowedChannelIds: u.allowedChannelIds || [], allowedModels: u.allowedModels || [],
          marketRatio: getUserMarketRatio(u),
        })) : null,
        rechargeRequests: (isAdminUser ? data.rechargeRequests : data.rechargeRequests.filter((r) => r.userId === user.id)).slice(0, 200),
        invites: isAdminUser ? data.invites : null,
        settings: isAdminUser ? data.settings : null,
      });
    }

    if (p === '/admin/api/channels' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const action = body.action;
      if (action === 'add' || action === 'update') {
        const id = body.id || JsonStore.genId('ch');
        const existing = data.channels.find((c) => c.id === id);
        if (!body.name || !body.baseUrl) return json(res, 400, { error: 'name 和 baseUrl 不能为空' });
        // 编辑时 Key 留空 + keepKey = 保持原 Key 不变
        const keepKey = action === 'update' && body.keepKey && existing;
        if (!body.apiKey && body.type !== 'ollama' && !keepKey) {
          return json(res, 400, { error: '需要填写 API Key（Ollama 类型除外）' });
        }
        const channelType = body.type || 'openai';
        const normalizedBaseUrl = String(body.baseUrl).replace(/\/+$/, '');
        const resolvedApiKey = keepKey ? existing.apiKey : (body.apiKey || '');
        let models = [...new Set((body.models || []).map((m) => String(m).trim()).filter(Boolean))];
        const allModels = body.allModels !== undefined ? Boolean(body.allModels) : Boolean(existing && existing.allModels);
        let modelSource = existing ? existing.modelSource || 'manual' : 'manual';
        let modelsSyncedAt = existing ? existing.modelsSyncedAt || null : null;
        let modelsSyncError = existing ? existing.modelsSyncError || null : null;
        if (allModels) {
          // 同一上游账号只配置一次：优先读取上游模型清单；失败时使用已同步的模型广场清单兜底。
          const probe = await discoverUpstreamModels({ baseUrl: normalizedBaseUrl, type: channelType, apiKey: resolvedApiKey });
          if (probe.ok && probe.models.length) {
            models = probe.models;
            modelSource = 'upstream';
            modelsSyncError = null;
          } else {
            models = marketModelNames();
            modelSource = 'market';
            modelsSyncError = probe.error || '上游未返回模型，已使用模型广场清单';
          }
          if (!models.length) return json(res, 400, { error: '无法获取上游模型，且模型广场清单为空，请稍后重试或手动填写模型' });
          modelsSyncedAt = new Date().toISOString();
        } else {
          modelSource = 'manual';
          modelsSyncedAt = null;
          modelsSyncError = null;
          if (!models.length) return json(res, 400, { error: '至少填写一个模型名' });
        }
        let upstreamBalance = existing ? (existing.upstreamBalance ?? null) : null;
        if (body.upstreamBalance !== undefined) {
          if (body.upstreamBalance === '' || body.upstreamBalance === null) upstreamBalance = null;
          else {
            const parsedBalance = Number(body.upstreamBalance);
            if (!Number.isFinite(parsedBalance)) return json(res, 400, { error: '上游账户余额必须是数字' });
            upstreamBalance = parsedBalance;
          }
        }
        let upstreamCurrency = existing ? (existing.upstreamCurrency || 'USD') : 'USD';
        if (body.upstreamCurrency !== undefined) {
          const parsedCurrency = String(body.upstreamCurrency || 'USD').trim().toUpperCase().slice(0, 10);
          if (!/^[A-Z]{2,10}$/.test(parsedCurrency)) return json(res, 400, { error: '余额币种格式不正确' });
          upstreamCurrency = parsedCurrency;
        }
        const balanceChanged = body.upstreamBalance !== undefined &&
          upstreamBalance !== (existing ? (existing.upstreamBalance ?? null) : null);
        const upstreamBalanceUpdatedAt = upstreamBalance == null
          ? null
          : (balanceChanged ? new Date().toISOString() : (existing ? existing.upstreamBalanceUpdatedAt || null : new Date().toISOString()));
        const item = {
          id, name: body.name, type: channelType,
          provider: body.provider !== undefined ? String(body.provider || '').slice(0, 40) : (existing ? existing.provider || '' : ''),
          baseUrl: normalizedBaseUrl,
          apiKey: resolvedApiKey, models, enabled: body.enabled !== false,
          createdAt: existing ? existing.createdAt : Date.now(), note: body.note || '',
          upstreamBalance, upstreamCurrency, upstreamBalanceUpdatedAt,
          billing: existing ? (existing.billing || null) : null,
          allModels, modelSource, modelsSyncedAt, modelsSyncError,
        };
        store.mutate((d) => {
          if (existing) Object.assign(existing, item);
          else d.channels.push(item);
        });
        return json(res, 200, { ok: true, channel: { ...item, apiKey: JsonStore.maskSecret(item.apiKey) } });
      }
      if (action === 'delete') {
        store.mutate((d) => {
          d.channels = d.channels.filter((c) => c.id !== body.id);
          d.tokens.forEach((t) => {
            t.channelIds = t.channelIds.filter((cid) => cid !== body.id);
          });
        });
        return json(res, 200, { ok: true });
      }
      if (action === 'toggle') {
        const ch = data.channels.find((c) => c.id === body.id);
        if (!ch) return json(res, 404, { error: '渠道不存在' });
        store.mutate(() => {
          ch.enabled = !ch.enabled;
        });
        return json(res, 200, { ok: true, enabled: ch.enabled });
      }
      if (action === 'syncModels') {
        const ch = data.channels.find((c) => c.id === body.id);
        if (!ch) return json(res, 404, { error: '渠道不存在' });
        if (!ch.allModels) return json(res, 400, { error: '该资源未开启「全部模型」' });
        const probe = await discoverUpstreamModels(ch);
        const fromUpstream = probe.ok && probe.models.length;
        const models = fromUpstream ? probe.models : marketModelNames();
        const modelSource = fromUpstream ? 'upstream' : 'market';
        const modelsSyncError = fromUpstream ? null : (probe.error || '上游未返回模型，已使用模型广场清单');
        store.mutate((d) => {
          const target = d.channels.find((c) => c.id === body.id);
          if (!target) return;
          target.models = models;
          target.modelSource = modelSource;
          target.modelsSyncedAt = new Date().toISOString();
          target.modelsSyncError = modelsSyncError;
        });
        return json(res, 200, {
          ok: true, count: models.length, modelSource,
          upstreamOk: Boolean(probe.ok), upstreamStatus: probe.status || 0, error: probe.error || null,
        });
      }
      if (action === 'syncBilling') {
        if (body.id) {
          const ch = data.channels.find((c) => c.id === body.id);
          if (!ch) return json(res, 404, { error: '渠道不存在' });
          const billing = await probeUpstreamBilling(ch);
          store.mutate((d) => {
            const target = d.channels.find((c) => c.id === body.id);
            if (target) target.billing = billing;
          });
          return json(res, 200, { ok: billing.ok, billing });
        }
        const results = [];
        for (const ch of data.channels) {
          const billing = await probeUpstreamBilling(ch);
          store.mutate((d) => {
            const target = d.channels.find((c) => c.id === ch.id);
            if (target) target.billing = billing;
          });
          results.push({ id: ch.id, name: ch.name, billing });
        }
        return json(res, 200, { ok: true, results });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/tokens' && req.method === 'POST') {
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const action = body.action;
      if (action === 'add') {
        if (!body.name) return json(res, 400, { error: '密钥名称不能为空' });
        const quotaLimit = body.quotaLimit === '' || body.quotaLimit === null || body.quotaLimit === undefined
          ? null
          : Math.max(0, Math.round(Number(body.quotaLimit) || 0));
        const resetPeriod = ['daily', 'weekly', 'monthly', 'none'].includes(body.resetPeriod) ? body.resetPeriod : 'none';
        const rpmLimit = body.rpmLimit === '' || body.rpmLimit === null || body.rpmLimit === undefined
          ? null : Math.max(1, Math.round(Number(body.rpmLimit) || 0));
        const tpmLimit = body.tpmLimit === '' || body.tpmLimit === null || body.tpmLimit === undefined
          ? null : Math.max(1, Math.round(Number(body.tpmLimit) || 0));
        let expiresAt = null;
        if (body.expiresAt) {
          const t = new Date(body.expiresAt).getTime();
          if (Number.isFinite(t)) expiresAt = new Date(t).toISOString();
        }
        // 令牌分组统一跟随用户授权，密钥不再保存独立分组限制
        const channelIds = [];
        const models = Array.isArray(body.models)
          ? [...new Set(body.models.map((m) => String(m).trim()).filter(Boolean))]
          : null;
        const accessError = validateTokenAccess(user, channelIds, models);
        if (accessError) return json(res, 403, { error: accessError });
        const item = {
          id: JsonStore.genId('tk'), name: body.name,
          key: JsonStore.genTokenKey(), enabled: body.enabled !== false,
          userId: user.id, // 密钥归属当前登录用户
          channelIds,
          models,
          createdAt: Date.now(), note: body.note || '',
          quotaLimit, resetPeriod, expiresAt, usage: null,
          rpmLimit, tpmLimit,
        };
        store.mutate((d) => d.tokens.push(item));
        return json(res, 200, { ok: true, token: item }); // 完整 Key 仅此一次返回
      }
      if (action === 'delete') {
        const tk = data.tokens.find((t) => t.id === body.id && t.userId === user.id);
        if (!tk) return json(res, 404, { error: '密钥不存在或无权操作' });
        store.mutate((d) => {
          d.tokens = d.tokens.filter((t) => t.id !== body.id);
        });
        return json(res, 200, { ok: true });
      }
      if (action === 'toggle') {
        const tk = data.tokens.find((t) => t.id === body.id && t.userId === user.id);
        if (!tk) return json(res, 404, { error: '密钥不存在或无权操作' });
        store.mutate(() => {
          tk.enabled = !tk.enabled;
        });
        return json(res, 200, { ok: true, enabled: tk.enabled });
      }
      if (action === 'update') {
        const tk = data.tokens.find((t) => t.id === body.id && t.userId === user.id);
        if (!tk) return json(res, 404, { error: '密钥不存在或无权操作' });
        let nextModels = tk.models;
        if (body.models !== undefined) {
          nextModels = body.models === null || body.models === ''
            ? null
            : [...new Set((body.models || []).map((m) => String(m).trim()).filter(Boolean))];
          const accessError = validateTokenAccess(user, tk.channelIds, nextModels);
          if (accessError) return json(res, 403, { error: accessError });
        }
        store.mutate(() => {
          if (body.name) tk.name = String(body.name).slice(0, 60);
          tk.note = body.note !== undefined ? String(body.note || '').slice(0, 200) : tk.note;
          if (body.quotaLimit !== undefined) {
            tk.quotaLimit = body.quotaLimit === '' || body.quotaLimit === null ? null : Math.max(0, Math.round(Number(body.quotaLimit) || 0));
          }
          if (body.resetPeriod !== undefined && ['daily', 'weekly', 'monthly', 'none'].includes(body.resetPeriod)) {
            tk.resetPeriod = body.resetPeriod;
            tk.usage = null; // 周期变化重置用量窗口
          }
          if (body.expiresAt !== undefined) {
            if (body.expiresAt === '' || body.expiresAt === null) tk.expiresAt = null;
            else {
              const t = new Date(body.expiresAt).getTime();
              if (Number.isFinite(t)) tk.expiresAt = new Date(t).toISOString();
            }
          }
          if (body.rpmLimit !== undefined) {
            tk.rpmLimit = body.rpmLimit === '' || body.rpmLimit === null ? null : Math.max(1, Math.round(Number(body.rpmLimit) || 0));
          }
          if (body.tpmLimit !== undefined) {
            tk.tpmLimit = body.tpmLimit === '' || body.tpmLimit === null ? null : Math.max(1, Math.round(Number(body.tpmLimit) || 0));
          }
          if (body.models !== undefined) {
            tk.models = nextModels;
          }
        });
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/token-key' && req.method === 'GET') {
      const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id');
      const tk = data.tokens.find((t) => t.id === id && t.userId === user.id);
      if (!tk) return json(res, 404, { error: '密钥不存在或无权查看' });
      return json(res, 200, { key: tk.key });
    }

    if (p === '/admin/api/channel-key' && req.method === 'GET') {
      if (!needAdmin()) return;
      const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id');
      const channel = data.channels.find((c) => c.id === id);
      if (!channel) return json(res, 404, { error: '渠道不存在' });
      return json(res, 200, { key: channel.apiKey || '' });
    }

    if (p === '/admin/api/test-channel' && req.method === 'POST') {
      if (!needAdmin()) return;
      // 支持两种用法：{channelId} 测试已保存渠道；{baseUrl,type,apiKey} 测试未保存配置
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const savedChannel = body.channelId ? data.channels.find((c) => c.id === body.channelId) : null;
      let channel = savedChannel;
      if (!channel) channel = { baseUrl: body.baseUrl || '', type: body.type || 'openai', apiKey: body.apiKey || '' };
      if (!channel.baseUrl) return json(res, 400, { error: '缺少 baseUrl' });
      const testUrl = joinUpstreamUrl(channel.baseUrl, '/models');
      const started = Date.now();
      try {
        const result = await new Promise((resolve, reject) => {
          const r = upstreamTransport(testUrl).get(testUrl, { headers: buildHeaders(channel, {}) }, (up) => {
            let raw = '';
            up.on('data', (c) => {
              raw += c;
              if (raw.length > 512 * 1024) up.destroy();
            });
            up.on('end', () => resolve({ status: up.statusCode, raw }));
          });
          r.setTimeout(15000, () => r.destroy(new Error('timeout')));
          r.on('error', reject);
        });
        let models = [];
        let modelListValid = false;
        try {
          const parsed = JSON.parse(result.raw);
          const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.data) ? parsed.data : null);
          if (list) {
            modelListValid = true;
            models = list.map((m) => typeof m === 'string' ? m : (m && m.id)).filter(Boolean).map(String);
          }
        } catch { /* 非 JSON 响应不是有效的模型列表 */ }
        const httpOk = result.status >= 200 && result.status < 300;
        const ok = httpOk && modelListValid;
        const error = ok ? null : (httpOk
          ? '上游返回的不是有效的模型列表，请检查 Base URL（通常以 /v1 结尾）'
          : 'HTTP ' + result.status);
        if (savedChannel) {
          store.mutate(() => {
            savedChannel.lastAuth = {
              ok, status: result.status, latencyMs: Date.now() - started,
              error, checkedAt: new Date().toISOString(),
            };
          });
        }
        return json(res, 200, { ok, status: result.status, latencyMs: Date.now() - started, models, error });
      } catch (err) {
        if (savedChannel) {
          store.mutate(() => {
            savedChannel.lastAuth = {
              ok: false, status: 0, latencyMs: Date.now() - started,
              error: String(err.message), checkedAt: new Date().toISOString(),
            };
          });
        }
        return json(res, 200, { ok: false, status: 0, latencyMs: Date.now() - started, models: [], error: String(err.message) });
      }
    }

    if (p === '/admin/api/clear-logs' && req.method === 'POST') {
      if (!needAdmin()) return;
      store.clearLogs();
      return json(res, 200, { ok: true });
    }

    if (p === '/admin/api/change-password' && req.method === 'POST') {
      const body = await readJson();
      if (!body || !body.newPassword) return json(res, 400, { error: '缺少 newPassword' });
      if (String(body.newPassword).length < 6) return json(res, 400, { error: '新密码至少 6 位' });
      if (!verifyPassword(body.oldPassword, user.passwordHash.salt, user.passwordHash.hash)) {
        return json(res, 401, { error: '原密码错误' });
      }
      store.mutate((d) => {
        const u = d.users.find((x) => x.id === user.id);
        if (u) u.passwordHash = hashPassword(body.newPassword);
      });
      return json(res, 200, { ok: true });
    }

    if (p === '/admin/api/quota' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const amount = Math.max(0, Math.round(Number(body.amount) || 0));
      const targetId = body.userId || user.id;
      const target = data.users.find((u) => u.id === targetId);
      if (!target) return json(res, 404, { error: '目标用户不存在' });
      if (body.action === 'add') {
        const bonus = Math.max(0, Math.round(Number(body.bonus) || 0));
        const credited = amount + bonus;
        store.mutate((d) => {
          const u = d.users.find((x) => x.id === targetId);
          u.quota += credited;
          d.quotaLogs.unshift({
            time: new Date().toISOString(), type: bonus > 0 ? '充值（含赠送）' : '手动充值',
            amount: credited, bonus: bonus || undefined, code: '', note: body.note || '', userId: targetId, targetUser: target.username,
          });
          if (d.quotaLogs.length > 200) d.quotaLogs.length = 200;
        });
        return json(res, 200, { ok: true, userQuota: target.quota, credited, bonus });
      }
      if (body.action === 'set') {
        store.mutate((d) => {
          const u = d.users.find((x) => x.id === targetId);
          u.quota = amount;
        });
        return json(res, 200, { ok: true, userQuota: target.quota });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/recharge-requests' && req.method === 'POST') {
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const action = body.action || 'create';
      if (action === 'create') {
        const amountYuan = Number(body.amountYuan);
        if (!Number.isFinite(amountYuan) || amountYuan <= 0) return json(res, 400, { error: '请输入有效的充值金额（元）' });
        if (amountYuan > 1000000) return json(res, 400, { error: '单次充值金额过大' });
        const quota = Math.round(amountYuan / YUAN_PER_QUOTA);
        if (quota < 1) return json(res, 400, { error: '充值金额过小' });
        const item = {
          id: JsonStore.genId('rq'), userId: user.id, username: user.username,
          amountYuan: Math.round(amountYuan * 100) / 100, quota,
          note: String(body.note || '').slice(0, 200),
          status: 'pending', createdAt: new Date().toISOString(),
          reviewedAt: null, reviewedBy: null, reviewNote: '',
        };
        store.mutate((d) => { d.rechargeRequests.unshift(item); });
        return json(res, 200, { ok: true, request: item });
      }
      const request = data.rechargeRequests.find((r) => r.id === body.id);
      if (!request) return json(res, 404, { error: '充值申请不存在' });
      if (action === 'cancel') {
        if (request.userId !== user.id) return json(res, 403, { error: '无权操作该充值申请' });
        if (request.status !== 'pending') return json(res, 400, { error: '该申请已处理，无法取消' });
        store.mutate((d) => {
          const r = d.rechargeRequests.find((x) => x.id === request.id);
          if (r) { r.status = 'cancelled'; r.reviewedAt = new Date().toISOString(); r.reviewedBy = user.username; }
        });
        return json(res, 200, { ok: true });
      }
      if (!needAdmin()) return;
      if (request.status !== 'pending') return json(res, 400, { error: '该申请已处理' });
      if (action === 'approve') {
        const target = data.users.find((u) => u.id === request.userId);
        if (!target) return json(res, 404, { error: '目标用户不存在' });
        store.mutate((d) => {
          const u = d.users.find((x) => x.id === request.userId);
          if (u) u.quota += request.quota;
          const r = d.rechargeRequests.find((x) => x.id === request.id);
          if (r) {
            r.status = 'approved';
            r.reviewedAt = new Date().toISOString();
            r.reviewedBy = user.username;
            r.reviewNote = String(body.note || '').slice(0, 200);
          }
          d.quotaLogs.unshift({
            time: new Date().toISOString(), type: '充值申请到账', amount: request.quota,
            note: request.note || '', userId: request.userId, targetUser: target.username, code: '',
          });
          if (d.quotaLogs.length > 200) d.quotaLogs.length = 200;
        });
        return json(res, 200, { ok: true, request, userQuota: target.quota });
      }
      if (action === 'reject') {
        store.mutate((d) => {
          const r = d.rechargeRequests.find((x) => x.id === request.id);
          if (r) {
            r.status = 'rejected';
            r.reviewedAt = new Date().toISOString();
            r.reviewedBy = user.username;
            r.reviewNote = String(body.note || '').slice(0, 200);
          }
        });
        return json(res, 200, { ok: true, request });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/redeem' && req.method === 'POST') {
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const code = normCode(body.code);
      if (!code) return json(res, 400, { error: '请输入兑换码' });
      const r = data.redemptions.find((x) => !x.used && normCode(x.code) === code);
      if (!r) return json(res, 404, { error: '兑换码不存在或已被使用' });
      store.mutate((d) => {
        const u = d.users.find((x) => x.id === user.id);
        u.quota += r.amount;
        const rr = d.redemptions.find((x) => x.id === r.id);
        rr.used = true;
        rr.usedAt = new Date().toISOString();
        rr.usedBy = user.username;
        d.quotaLogs.unshift({ time: rr.usedAt, type: '兑换码充值', amount: r.amount, code: r.code, note: '', userId: user.id });
        if (d.quotaLogs.length > 200) d.quotaLogs.length = 200;
      });
      return json(res, 200, { ok: true, amount: r.amount, userQuota: user.quota });
    }

    if (p === '/admin/api/redemptions' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      if (body.action === 'generate') {
        const amount = Math.max(1, Math.round(Number(body.amount) || 0));
        const count = Math.min(100, Math.max(1, Math.round(Number(body.count) || 1)));
        const items = [];
        store.mutate((d) => {
          for (let i = 0; i < count; i++) {
            const item = {
              id: JsonStore.genId('cd'), code: genCode(), amount,
              used: false, usedAt: null, createdAt: new Date().toISOString(),
            };
            d.redemptions.push(item);
            items.push(item);
          }
        });
        return json(res, 200, { ok: true, items });
      }
      if (body.action === 'delete') {
        const r = data.redemptions.find((x) => x.id === body.id);
        if (!r || r.used) return json(res, 400, { error: '只能删除未使用的兑换码' });
        store.mutate((d) => {
          d.redemptions = d.redemptions.filter((x) => x.id !== body.id);
        });
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/pricing' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      if (body.action === 'setMarketFormula') {
        const exchangeRate = Number(body.exchangeRate);
        const discount = Number(body.discount);
        if (!Number.isFinite(exchangeRate) || exchangeRate <= 0 || exchangeRate > 1000) {
          return json(res, 400, { error: '汇率必须是大于 0 且不超过 1000 的数字' });
        }
        if (!Number.isFinite(discount) || discount < 0 || discount > 1000) {
          return json(res, 400, { error: '折扣必须是 0 到 1000 之间的数字' });
        }
        const config = {
          exchangeRate: Math.round(exchangeRate * 10000) / 10000,
          discount: Math.round(discount * 10000) / 10000,
        };
        store.mutate((d) => { d.marketConfig = config; });
        return json(res, 200, {
          ok: true,
          config: { ...config, multiplier: Math.round(config.exchangeRate * config.discount * 1e8) / 1e8 },
        });
      }
      if (body.action === 'syncMarket') {
        let snapshot;
        try {
          const response = await fetch(REFERENCE_PRICING_URL, {
            headers: { accept: 'application/json', 'user-agent': 'MinMaxAI-Market-Prices/1.0 (admin sync)' },
            signal: AbortSignal.timeout(30000),
          });
          if (!response.ok) throw new Error('HTTP ' + response.status);
          snapshot = normalizeReferencePricing(await response.json());
        } catch (err) {
          return json(res, 502, { error: '参考站价格同步失败：' + String(err && err.message ? err.message : err).slice(0, 160) });
        }
        store.mutate((d) => {
          d.marketCatalog = snapshot;
          // 之前使用模型广场清单兜底的「全部模型」资源，跟随同步结果刷新模型清单
          const names = snapshot.models.map((m) => m.model);
          for (const c of d.channels) {
            if (c.allModels && c.modelSource === 'market') {
              c.models = names;
              c.modelsSyncedAt = snapshot.fetchedAt;
              c.modelsSyncError = null;
            }
          }
        });
        return json(res, 200, {
          ok: true, count: snapshot.models.length, fetchedAt: snapshot.fetchedAt, pricingVersion: snapshot.pricingVersion,
        });
      }
      const model = String(body.model || '').trim();
      if (!model) return json(res, 400, { error: '缺少模型名' });
      if (body.action === 'set') {
        const inputRatio = Number(body.inputRatio);
        const outputRatio = Number(body.outputRatio);
        if (!Number.isFinite(inputRatio) || !Number.isFinite(outputRatio) || inputRatio < 0 || outputRatio < 0) {
          return json(res, 400, { error: '倍率必须是大于等于 0 的数字' });
        }
        store.mutate((d) => {
          d.pricing[model] = { inputRatio, outputRatio };
        });
        return json(res, 200, { ok: true });
      }
      if (body.action === 'reset') {
        store.mutate((d) => {
          delete d.pricing[model];
        });
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/settings' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      if (body.action === 'setSiteName') {
        const name = String(body.siteName || '').trim().slice(0, 60);
        if (!name) return json(res, 400, { error: '站点名称不能为空' });
        store.mutate((d) => {
          d.meta.siteName = name;
        });
        return json(res, 200, { ok: true, siteName: name });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/policies' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const action = body.action;
      if (action === 'add' || action === 'update') {
        const name = String(body.name || '').trim();
        if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name)) {
          return json(res, 400, { error: '策略名只允许字母/数字/下划线/连字符，1-40 位' });
        }
        const type = body.type === 'weighted' ? 'weighted' : 'failover';
        const steps = (Array.isArray(body.steps) ? body.steps : [])
          .map((s) => ({
            model: String((s && s.model) || '').trim(),
            weight: Math.max(0, Number((s && s.weight) || 1) || 1),
          }))
          .filter((s) => s.model);
        if (!steps.length) return json(res, 400, { error: '至少需要一个策略步骤（模型）' });
        const item = { name, type, steps, createdAt: (data.policies[name] && data.policies[name].createdAt) || Date.now() };
        store.mutate((d) => {
          d.policies[name] = item;
        });
        return json(res, 200, { ok: true, policy: item });
      }
      if (action === 'delete') {
        const name = String(body.name || '').trim();
        if (!data.policies[name]) return json(res, 404, { error: '策略不存在' });
        store.mutate((d) => {
          delete d.policies[name];
        });
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/stats' && req.method === 'GET') {
      const logs = scopeLogs();
      return json(res, 200, buildUsageStats(logs));
    }

    if (p === '/admin/api/export-logs' && req.method === 'GET') {
      const head = ['时间', '密钥', '用户', '模型', '渠道', '状态', '耗时ms', 'TTFTms', '输入Token', '输出Token', '费用额度', 'finish_reason', '尝试次数', '策略', '错误'];
      const escCsv = (v) => {
        const s = String(v === null || v === undefined ? '' : v);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const userName = (l) => {
        const t = data.tokens.find((x) => x.id === l.tokenId);
        const u = t && data.users.find((x) => x.id === t.userId);
        return u ? u.username : '';
      };
      const scoped = scopeLogs();
      const rows = scoped.map((l) => [
        l.time, l.tokenName, userName(l), l.model, l.channelName, l.ok ? l.status : 'ERR',
        l.latencyMs, l.ttftMs === null || l.ttftMs === undefined ? '' : l.ttftMs,
        l.promptTokens, l.completionTokens, l.cost, l.finishReason, l.attempts, l.policy, l.error,
      ].map(escCsv).join(','));
      const csv = '\uFEFF' + [head.join(','), ...rows].join('\r\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="gateway-logs.csv"',
      });
      return res.end(csv);
    }

    if (p === '/admin/api/users' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const action = body.action;
      if (action === 'add') {
        const username = String(body.username || '').trim();
        if (!/^[a-zA-Z0-9_-]{2,24}$/.test(username)) return json(res, 400, { error: '用户名只允许字母/数字/下划线/连字符，2-24 位' });
        if (data.users.some((u) => u.username === username)) return json(res, 400, { error: '用户名已存在' });
        if (!body.password || String(body.password).length < 6) return json(res, 400, { error: '密码至少 6 位' });
        const initialQuota = body.quota === undefined || body.quota === null ? data.settings.initialQuota : Math.max(0, Math.round(Number(body.quota) || 0));
        const item = {
          id: JsonStore.genId('u'), username,
          passwordHash: hashPassword(body.password),
          role: body.role === 'admin' ? 'admin' : 'user',
          quota: initialQuota, disabled: false, createdAt: new Date().toISOString(),
          pendingApproval: false,
          allowedChannelIds: [], allowedModels: [], marketRatio: 1,
        };
        store.mutate((d) => d.users.push(item));
        return json(res, 200, { ok: true, user: { id: item.id, username: item.username, role: item.role, quota: item.quota, disabled: false, pendingApproval: false, allowedChannelIds: [], allowedModels: [], marketRatio: 1 } });
      }
      const target = data.users.find((u) => u.id === body.id);
      if (!target) return json(res, 404, { error: '用户不存在' });
      if (action === 'toggle') {
        if (target.username === 'admin') return json(res, 400, { error: '不能停用初始管理员' });
        store.mutate(() => { target.disabled = !target.disabled; });
        return json(res, 200, { ok: true, disabled: target.disabled });
      }
      if (action === 'approve') {
        store.mutate(() => { target.pendingApproval = false; });
        return json(res, 200, { ok: true, pendingApproval: false });
      }
      if (action === 'reject') {
        if (target.username === 'admin') return json(res, 400, { error: '不能拒绝初始管理员' });
        if (!target.pendingApproval) return json(res, 400, { error: '该账号无需审核' });
        store.mutate((d) => {
          d.users = d.users.filter((u) => u.id !== body.id);
          d.tokens = d.tokens.filter((t) => t.userId !== body.id);
          d.rechargeRequests = (d.rechargeRequests || []).filter((r) => r.userId !== body.id);
          d.invites = (d.invites || []).filter((iv) => !(iv.usedById === body.id));
        });
        return json(res, 200, { ok: true });
      }
      if (action === 'setQuota') {
        const amount = Math.max(0, Math.round(Number(body.quota) || 0));
        store.mutate(() => { target.quota = amount; });
        return json(res, 200, { ok: true, quota: target.quota });
      }
      if (action === 'setAccess') {
        let allowedChannelIds = Array.isArray(body.allowedChannelIds)
          ? [...new Set(body.allowedChannelIds.map((id) => String(id)).filter(Boolean))]
          : [];
        let allowedModels = Array.isArray(body.allowedModels)
          ? [...new Set(body.allowedModels.map((m) => String(m).trim()).filter(Boolean))]
          : [];
        const missingChannel = allowedChannelIds.find((id) => !data.channels.some((c) => c.id === id));
        if (missingChannel) return json(res, 400, { error: '包含不存在的资源' });
        // “全选现有资源/模型”与空数组同义：代表全部，且以后新增的资源/模型自动包含
        const allChannelIds = data.channels.map((c) => c.id);
        if (allowedChannelIds.length && allChannelIds.length &&
            allChannelIds.every((id) => allowedChannelIds.includes(id))) allowedChannelIds = [];
        const allModelNames = [...new Set(data.channels.flatMap((c) => c.models || []))];
        if (allowedModels.length && allModelNames.length &&
            allModelNames.every((m) => allowedModels.includes(m))) allowedModels = [];
        store.mutate(() => {
          target.allowedChannelIds = allowedChannelIds;
          target.allowedModels = allowedModels;
        });
        return json(res, 200, { ok: true, allowedChannelIds, allowedModels });
      }
      if (action === 'setMarketRatio') {
        if (target.role === 'admin') return json(res, 400, { error: '管理员账号不参与客户倍率' });
        const ratio = Number(body.marketRatio);
        if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1000) {
          return json(res, 400, { error: '模型广场倍率必须是 0 到 1000 之间的数字' });
        }
        const rounded = Math.round(ratio * 10000) / 10000;
        store.mutate(() => { target.marketRatio = rounded; });
        return json(res, 200, { ok: true, marketRatio: target.marketRatio });
      }
      if (action === 'resetPassword') {
        if (!body.password || String(body.password).length < 6) return json(res, 400, { error: '密码至少 6 位' });
        store.mutate(() => { target.passwordHash = hashPassword(body.password); });
        return json(res, 200, { ok: true });
      }
      if (action === 'delete') {
        if (target.username === 'admin') return json(res, 400, { error: '不能删除初始管理员' });
        store.mutate((d) => {
          d.users = d.users.filter((u) => u.id !== body.id);
          d.tokens = d.tokens.filter((t) => t.userId !== body.id);
          d.rechargeRequests = (d.rechargeRequests || []).filter((r) => r.userId !== body.id);
          d.invites = (d.invites || []).filter((iv) => !(
            iv.usedById === body.id ||
            (iv.usedBy === target.username && (!iv.usedById || iv.usedById === body.id))
          ));
        });
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/invites' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      if (body.action === 'generate') {
        const count = Math.min(50, Math.max(1, Math.round(Number(body.count) || 1)));
        const items = [];
        store.mutate((d) => {
          for (let i = 0; i < count; i++) {
            const item = {
              id: JsonStore.genId('iv'), code: crypto.randomBytes(5).toString('hex').toUpperCase(),
              used: false, usedBy: null, usedAt: null, createdAt: new Date().toISOString(),
            };
            d.invites.push(item);
            items.push(item);
          }
        });
        return json(res, 200, { ok: true, items });
      }
      if (body.action === 'delete') {
        const iv = data.invites.find((x) => x.id === body.id);
        if (!iv || iv.used) return json(res, 400, { error: '只能删除未使用的邀请码' });
        store.mutate((d) => {
          d.invites = d.invites.filter((x) => x.id !== body.id);
        });
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: '未知 action' });
    }

    return json(res, 404, { error: '未知管理接口' });
  }

  const server = http.createServer(handle);
  return { server, store, data, initialPassword, explicitAdminPassword };
}

// ---------------------------------------------------------------------------
// 直接运行入口
// ---------------------------------------------------------------------------
if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/')}`).href) {
  const port = parseInt(process.env.PORT || '3000', 10);
  const host = process.env.HOST || '127.0.0.1';
  const { server, initialPassword, data, explicitAdminPassword } = createGateway(
    process.env.STORE ? { storePath: process.env.STORE } : {}
  );
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[ai-gateway] 端口 ${port} 已被占用，请用环境变量换一个端口，例如: $env:PORT=3001; node server.js`);
      process.exit(1);
    }
    throw err;
  });
  server.listen(port, host, () => {
    console.log('==============================================================');
    console.log('  MinMaxAI 已启动（统一 AI 模型网关）');
    console.log(`  管理后台: http://${host}:${port}/`);
    console.log(`  统一 API 地址: http://${host}:${port}/v1`);
    const admin = data.users.find((u) => u.username === 'admin');
    console.log(`  管理员账号: ${admin ? admin.username : '（未初始化）'}`);
    if (initialPassword && !explicitAdminPassword) {
      console.log(`  初始管理员密码: ${initialPassword}（首次启动随机生成，请立即登录并修改）`);
    } else if (initialPassword) {
      console.log('  本次启动用 ADMIN_PASSWORD 重置了管理员密码');
    } else {
      console.log('  管理员密码沿用上次保存值（可用环境变量 ADMIN_PASSWORD 重置）');
    }
    console.log('  提示: 管理员可创建用户 / 生成邀请码 / 卡密充值，用户注册后可自助管理密钥');
    console.log('==============================================================');
  });
}
