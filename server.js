// ============================================================================
//  AI 聚合中转站（学习用迷你 New-API）—— 主程序
//
//  功能：
//   1. OpenAI 兼容统一入口：/v1/chat/completions、/v1/embeddings、/v1/models
//   2. 渠道（Channel）：管理各家平台的 BaseURL + API Key + 模型列表
//   3. 令牌（Token）：统一 sk- 开头的密钥，可限定可用渠道
//   4. SSE 流式透传、按模型轮询路由、上游失败自动故障转移
//   5. 请求日志与 Token 用量统计
//   6. Web 管理后台（/，密码保护）
//
//  启动：node server.js
//  环境变量：PORT(默认3000) HOST(默认127.0.0.1) STORE(数据文件路径)
//           ADMIN_PASSWORD(设置/重置管理密码)
// ============================================================================
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { JsonStore, verifyPassword, hashPassword } from './lib/store.js';
import { PROVIDER_PRESETS, DEFAULT_PRICING } from './lib/providers.js';
import { buildHeaders, transformRequestBody, joinUpstreamUrl, extractUsage, extractFinishReason } from './lib/adapters.js';
import { maskPii } from './lib/mask.js';
import { renderMarkdown, makeExcerpt } from './lib/markdown.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_ATTEMPTS = 3; // 同一请求最多尝试几个渠道
const TOKENS_PER_QUOTA = 100; // 计费口径：1 额度 = 100 tokens（学习演示用）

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
  if (!data.meta.siteName) data.meta.siteName = 'AI 聚合中转站';
  data.pricing ||= {};
  data.redemptions ||= [];
  data.quotaLogs ||= [];
  data.policies ||= {}; // { [name]: { type, steps: [{model, weight}] } } 命名路由策略
  data.invites ||= []; // 邀请码：{ id, code, used, usedBy, usedAt, createdAt }
  data.settings ||= {};
  if (typeof data.settings.initialQuota !== 'number') data.settings.initialQuota = 1000; // 新用户初始额度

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
  });
  // 显式提供的 ADMIN_PASSWORD 重置 admin 用户密码
  if (explicitAdminPassword) {
    const admin = data.users.find((u) => u.username === 'admin') || data.users[0];
    if (admin) admin.passwordHash = hashPassword(explicitAdminPassword);
  }
  data.tokens.forEach((t) => {
    if (t.quotaLimit === undefined) t.quotaLimit = null; // 令牌额度上限（null=不限）
    if (!t.resetPeriod) t.resetPeriod = 'none'; // none|daily|weekly|monthly
    if (t.expiresAt === undefined) t.expiresAt = null; // ISO 时间，null=永不过期
    if (!t.usage) t.usage = null; // { periodStart, used }
    if (t.rpmLimit === undefined) t.rpmLimit = null; // 每分钟请求数上限
    if (t.tpmLimit === undefined) t.tpmLimit = null; // 每分钟 Token 数上限
    if (!t.userId) t.userId = 'u_admin';
  });
  if (typeof data.counters.quotaUsed !== 'number') data.counters.quotaUsed = 0;
  data.channels.forEach((c) => {
    if (c.provider === undefined) c.provider = ''; // 渠道所属平台（预设 id），用于分组展示
  });

  // ---- CMS（内容管理）数据：全局设置 / 首页文案 / 文章 / FAQ ----
  if (!data.cms || typeof data.cms !== 'object') data.cms = {};
  const cms = data.cms;
  cms.settings ||= {
    siteName: data.meta.siteName || 'AI 聚合中转站',
    siteDescription: '统一的 AI 模型聚合网关：一个入口调用所有模型',
    announcement: { text: '', linkLabel: '', href: '' },
    contact: { email: '', phone: '', wechat: '' },
    footer: { icp: '' },
  };
  cms.settings.siteName = data.meta.siteName || cms.settings.siteName;
  cms.home ||= {
    eyebrow: 'AI 应用基础设施 · 统一模型网关',
    title: '统一 API 网关，接入海量 AI 模型',
    subtitle: '通过标准、统一的 API 协议访问全品类大模型。一个令牌调用所有模型，内置渠道管理、倍率计费与用量监控。',
    primaryCta: { label: '进入控制台', href: '/console' },
    secondaryCta: { label: '浏览模型目录', href: '/models' },
  };
  cms.insights ||= [];
  cms.faqs ||= [
    { id: 'faq_1', question: '什么是 AI 聚合中转站？', answer: '把多家大模型平台的 API Key 统一接入一个网关，对外提供统一的 OpenAI 兼容接口，并支持多用户、额度计费与限流。' },
    { id: 'faq_2', question: '接入需要改代码吗？', answer: '不需要。把客户端或 SDK 的 Base URL 指向本网关、API Key 换成令牌即可，其余用法与 OpenAI 完全一致。' },
    { id: 'faq_3', question: '怎么充值额度？', answer: '管理员生成兑换码（卡密）后，用户在控制台「兑换码」页输入即可到账；管理员也可以在「充值管理」直接给用户加额度。' },
  ];
  if (!Array.isArray(cms.insights) || !cms.insights.length) {
    cms.insights = [{
      id: JsonStore.genId('in'),
      slug: 'getting-started',
      title: '新手指南：用 OpenAI 兼容接口接入本网关',
      date: new Date().toISOString().slice(0, 10),
      category: '指南',
      cover: '',
      summary: '三步完成接入：获取令牌 → 配置 Base URL → 发送第一个请求。',
      draft: false,
      body: '# 三步完成接入\n\n1. 登录控制台，在「令牌」页创建一个令牌并保存 `sk-...`\n2. 把客户端的 Base URL 设为 `http://你的地址:3000/v1`\n3. 发送请求：\n\n```bash\ncurl http://127.0.0.1:3000/v1/chat/completions \\\n  -H "Authorization: Bearer sk-你的令牌Key" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"model":"deepseek-chat","messages":[{"role":"user","content":"你好"}]}\'\n```\n\n> 提示：没有真实 Key 时，可运行 mock-upstream.js 启动本地假上游做全链路练习。',
      createdAt: new Date().toISOString(),
    }];
  }

  // ---- 页面与静态文件按需读取（后台改完即生效，无需重启）----
  function sendHtml(res, fileName) {
    try {
      const html = fs.readFileSync(path.join(__dirname, 'public', fileName), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  }
  const STATIC_TYPES = {
    '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  };
  function sendStatic(res, filePath) {
    try {
      const ext = path.extname(filePath).toLowerCase();
      const buf = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': STATIC_TYPES[ext] || 'application/octet-stream' });
      res.end(buf);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  }

  const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const homeHtml = fs.readFileSync(path.join(__dirname, 'public', 'home.html'), 'utf8');
  const modelsHtml = fs.readFileSync(path.join(__dirname, 'public', 'models.html'), 'utf8');

  // ---- 计费：模型倍率 + 额度扣除 ----
  function getPricing(model) {
    const p = data.pricing[model];
    const fallback = DEFAULT_PRICING[model] || { input: 1, output: 1 };
    return {
      inputRatio: p && typeof p.inputRatio === 'number' ? p.inputRatio : fallback.input,
      outputRatio: p && typeof p.outputRatio === 'number' ? p.outputRatio : fallback.output,
      custom: Boolean(p),
    };
  }

  function calcCost(model, promptTokens, completionTokens) {
    const pr = getPricing(model);
    // 向上取整：任何有效请求至少消耗 1 额度
    return Math.ceil((promptTokens * pr.inputRatio + completionTokens * pr.outputRatio) / TOKENS_PER_QUOTA);
  }

  function deductQuota(model, promptTokens, completionTokens) {
    const cost = calcCost(model, promptTokens, completionTokens);
    store.mutate((d) => {
      d.meta.userQuota = Math.max(0, d.meta.userQuota - cost);
    });
    // 注意：今日消耗统计由 store.addLog 按 entry.cost 记账，这里不重复累加
    return cost;
  }

  // 每用户额度扣费：从令牌所属用户额度池扣除
  function deductUserQuota(userId, model, promptTokens, completionTokens) {
    const cost = calcCost(model, promptTokens, completionTokens);
    store.mutate((d) => {
      const u = d.users.find((x) => x.id === userId);
      if (u) u.quota = Math.max(0, u.quota - cost);
      // 注意：今日消耗统计由 store.addLog 按 entry.cost 记账，这里不重复累加
    });
    return cost;
  }

  // ---- 每令牌 RPM/TPM 限流（内存滑动窗口，重启归零；学习版实现）----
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

  // ---- 令牌限额：重置周期窗口内累计用量 ----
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

  // 多维聚合（模型/渠道/令牌），供用量分析与 CSV；可传日志子集（按用户隔离）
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

  // 每模型轮询游标（内存态，重启归零）
  const rrCursor = new Map();
  function pickChannelCandidates(token, model) {
    const list = data.channels.filter(
      (c) =>
        c.enabled &&
        c.models.includes(model) &&
        (token.channelIds.length === 0 || token.channelIds.includes(c.id))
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
    return data.users.find((u) => u.username === username && !u.disabled) || null;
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
    if (!owner || owner.disabled) return null; // 所属用户停用则令牌失效
    return t;
  }

  // 向单个上游渠道发起请求；返回 { upRes, isStream, started, controller } 或抛错
  function requestUpstream(channel, pathName, body, req, res) {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const payload = JSON.stringify(transformRequestBody(channel, body));
      const started = Date.now();
      const upstreamReq = http.request(
        joinUpstreamUrl(channel.baseUrl, pathName),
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
          'X-Provider-Served': headerSafe(channel.name),
          'X-Gateway-Attempts': String(attempts.n),
        };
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

  // 渠道连通性测试（单渠道 / 批量共用）
  function testChannel(channel) {
    return new Promise((resolve) => {
      const testUrl = joinUpstreamUrl(channel.baseUrl, '/models');
      const started = Date.now();
      try {
        const req = http.get(testUrl, { headers: buildHeaders(channel, {}) }, (up) => {
          let raw = '';
          up.on('data', (c) => {
            raw += c;
            if (raw.length > 512 * 1024) up.destroy();
          });
          up.on('end', () => {
            let models = [];
            try {
              const parsed = JSON.parse(raw);
              models = (parsed.data || []).map((m) => m.id);
            } catch { /* 忽略 */ }
            const ok = up.statusCode >= 200 && up.statusCode < 300;
            resolve({ ok, status: up.statusCode, latencyMs: Date.now() - started, models });
          });
        });
        req.setTimeout(15000, () => req.destroy(new Error('timeout')));
        req.on('error', (err) => resolve({ ok: false, status: 0, latencyMs: Date.now() - started, models: [], error: String(err.message) }));
      } catch (err) {
        resolve({ ok: false, status: 0, latencyMs: Date.now() - started, models: [], error: String(err.message) });
      }
    });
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
    // 公开落地首页（按需读取文件，后台改完即生效，无需重启）
    if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/home')) {
      return sendHtml(res, 'home.html');
    }
    // 管理控制台
    if (req.method === 'GET' && p === '/console') {
      return sendHtml(res, 'index.html');
    }
    // 公开模型目录页
    if (req.method === 'GET' && p === '/models') {
      return sendHtml(res, 'models.html');
    }
    // 公共样式与脚本、CMS 文章页、上传的图片
    if (req.method === 'GET' && p === '/theme.css') return sendStatic(res, path.join(__dirname, 'public', 'theme.css'));
    if (req.method === 'GET' && p === '/console.css') return sendStatic(res, path.join(__dirname, 'public', 'console.css'));
    if (req.method === 'GET' && p === '/site.js') return sendStatic(res, path.join(__dirname, 'public', 'site.js'));
    if (req.method === 'GET' && p === '/insights') return sendHtml(res, 'insights.html');
    if (req.method === 'GET' && /^\/insights\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(p)) return sendHtml(res, 'insight.html');
    if (req.method === 'GET' && p.startsWith('/uploads/')) {
      const name = decodeURIComponent(p.slice('/uploads/'.length));
      if (!/^[a-zA-Z0-9._-]+$/.test(name) || name.includes('..')) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
      return sendStatic(res, path.join(__dirname, 'public', 'uploads', name));
    }
    if (req.method === 'GET' && p === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    // --- 公开站点信息（供落地页/模型目录使用，不含任何密钥）---
    if (req.method === 'GET' && p === '/api/public/site') {
      const byModel = new Map();
      for (const c of data.channels) {
        if (!c.enabled) continue;
        for (const m of c.models) {
          if (!byModel.has(m)) byModel.set(m, []);
          byModel.get(m).push(c.name);
        }
      }
      const models = [];
      for (const [model, channels] of byModel) {
        const pr = getPricing(model);
        models.push({
          model,
          channels: [...new Set(channels)].sort(),
          inputRatio: pr.inputRatio,
          outputRatio: pr.outputRatio,
          customPricing: Boolean(data.pricing[model]),
        });
      }
      models.sort((a, b) => a.model.localeCompare(b.model));
      const totalLogs = data.logs.length;
      const okLogs = data.logs.filter((l) => l.ok).length;
      const publishedInsights = data.cms.insights
        .filter((x) => !x.draft)
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
        .map((x) => ({ id: x.id, slug: x.slug, title: x.title, date: x.date, category: x.category, summary: x.summary, cover: x.cover || '' }));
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
        cms: {
          settings: data.cms.settings,
          home: data.cms.home,
          faqs: data.cms.faqs,
          insights: publishedInsights.slice(0, 6),
        },
      });
    }

    // --- 公开文章接口 ---
    if (req.method === 'GET' && p === '/api/public/insights') {
      const list = data.cms.insights
        .filter((x) => !x.draft)
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
        .map((x) => ({ slug: x.slug, title: x.title, date: x.date, category: x.category, summary: x.summary, cover: x.cover || '' }));
      return json(res, 200, { insights: list });
    }
    if (req.method === 'GET' && p.startsWith('/api/public/insights/')) {
      const slug = decodeURIComponent(p.slice('/api/public/insights/'.length));
      const item = data.cms.insights.find((x) => x.slug === slug && !x.draft);
      if (!item) return json(res, 404, { error: '文章不存在' });
      return json(res, 200, { ...item, html: renderMarkdown(item.body), excerpt: makeExcerpt(item.body) });
    }

    // --- 公开认证接口（邀请码注册 / 站点配置）---
    if (req.method === 'GET' && p === '/api/auth/config') {
      return json(res, 200, { siteName: data.meta.siteName, registrationMode: 'invite', allowRegister: true });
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
      if (!inviteCode) return json(res, 400, { error: '请输入邀请码' });
      const invite = data.invites.find((x) => !x.used && normCode(x.code) === inviteCode);
      if (!invite) return json(res, 400, { error: '邀请码无效或已被使用' });
      const item = {
        id: JsonStore.genId('u'), username,
        passwordHash: hashPassword(password),
        role: 'user', quota: data.settings.initialQuota,
        disabled: false, createdAt: new Date().toISOString(),
      };
      store.mutate((d) => {
        d.users.push(item);
        const iv = d.invites.find((x) => x.id === invite.id);
        iv.used = true;
        iv.usedAt = new Date().toISOString();
        iv.usedBy = username;
      });
      makeSession(res, item);
      return json(res, 200, { ok: true, username: item.username, role: item.role, quota: item.quota });
    }

    // --- 管理后台 API（Cookie 会话保护）---
    if (p.startsWith('/admin/api/')) return handleAdmin(req, res, p);

    // --- OpenAI 兼容 API ---
    if (req.method === 'GET' && p === '/v1/models') {
      const token = getTokenFromRequest(req);
      if (!token) return json(res, 401, openaiError(401, '无效或已过期的 API Key', 'invalid_request_error', 'invalid_api_key'));
      const models = new Set();
      for (const c of data.channels) {
        if (!c.enabled) continue;
        if (token.channelIds.length && !token.channelIds.includes(c.id)) continue;
        c.models.forEach((m) => models.add(m));
      }
      // 路由策略以 policy/<name> 形式暴露为可调用模型名
      for (const name of Object.keys(data.policies)) models.add('policy/' + name);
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

      // 令牌级限额/过期检查（结构化错误，附 limit_source 与充值引导）
      if (token.expiresAt && Date.now() > new Date(token.expiresAt).getTime()) {
        return json(res, 401, openaiError(401, '令牌已过期，请在后台更新过期时间或重新创建令牌', 'invalid_request_error', 'token_expired'));
      }
      const tUsage = getTokenUsage(token);
      if (token.quotaLimit != null && tUsage.used >= token.quotaLimit) {
        const resetAt = tUsage.windowStart ? new Date(tUsage.windowStart + resetPeriodMs(token.resetPeriod)).toISOString() : null;
        return json(res, 429, {
          error: {
            message: `令牌额度已用尽（${tUsage.used}/${token.quotaLimit}），${resetAt ? '将于 ' + resetAt.slice(0, 16).replace('T', ' ') + ' UTC 重置' : '请提高上限或新建令牌'}`,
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

      // 用户额度预检：按令牌所属用户的额度池判断，不足直接拒绝
      const owner = data.users.find((u) => u.id === token.userId);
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
    const scopeTokens = () => (isAdminUser ? data.tokens : data.tokens.filter((t) => t.userId === user.id));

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
      // 汇总指标（渠道总览/概览统计条用）
      const totals = (() => {
        let inputTokens = 0, outputTokens = 0, errors = 0, latencyTotal = 0, cost = 0;
        for (const l of logs) {
          inputTokens += l.promptTokens || 0;
          outputTokens += l.completionTokens || 0;
          if (!l.ok) errors += 1;
          latencyTotal += l.latencyMs || 0;
          cost += l.cost || 0;
        }
        return {
          inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
          requests: logs.length, errors,
          successRate: logs.length ? Math.round(((logs.length - errors) / logs.length) * 1000) / 10 : 100,
          avgLatencyMs: logs.length ? Math.round(latencyTotal / logs.length) : 0,
          cost,
        };
      })();
      return json(res, 200, {
        me: { id: user.id, username: user.username, role: user.role, quota: user.quota, disabled: user.disabled, createdAt: user.createdAt },
        channels: data.channels.map((c) => ({ ...c, apiKey: JsonStore.maskSecret(c.apiKey) })),
        tokens: tokens.map((t) => ({ ...t, key: JsonStore.maskSecret(t.key) })),
        logs: logs.slice(0, 200),
        counters: isAdminUser ? data.counters : null,
        totals,
        presets: PROVIDER_PRESETS,
        siteName: data.meta.siteName,
        quota: user.quota,
        quotaUsedToday: isAdminUser ? data.counters.quotaUsed || 0 : userQuotaUsedToday,
        pricing: data.pricing,
        defaultPricing: DEFAULT_PRICING,
        redemptions: isAdminUser ? data.redemptions : [],
        quotaLogs: (isAdminUser ? data.quotaLogs : data.quotaLogs.filter((l) => l.userId === user.id)).slice(0, 100),
        dailyStats: buildDailyStats(isAdminUser ? data.logs : logs),
        tokenStats,
        policies: data.policies,
        users: isAdminUser ? data.users.map((u) => ({ id: u.id, username: u.username, role: u.role, quota: u.quota, disabled: u.disabled, createdAt: u.createdAt, tokenCount: data.tokens.filter((t) => t.userId === u.id).length })) : null,
        invites: isAdminUser ? data.invites : null,
        settings: isAdminUser ? data.settings : null,
        cms: isAdminUser ? data.cms : null,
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
        const models = [...new Set((body.models || []).map((m) => String(m).trim()).filter(Boolean))];
        if (!body.name || !body.baseUrl) return json(res, 400, { error: 'name 和 baseUrl 不能为空' });
        if (!models.length) return json(res, 400, { error: '至少填写一个模型名' });
        // 编辑时 Key 留空 + keepKey = 保持原 Key 不变
        const keepKey = action === 'update' && body.keepKey && existing;
        if (!body.apiKey && body.type !== 'ollama' && !keepKey) {
          return json(res, 400, { error: '需要填写 API Key（Ollama 类型除外）' });
        }
        const item = {
          id, name: body.name, type: body.type || 'openai',
          provider: body.provider !== undefined ? String(body.provider || '') : (existing ? existing.provider || '' : ''),
          baseUrl: body.baseUrl.replace(/\/+$/, ''),
          apiKey: keepKey ? existing.apiKey : body.apiKey || '', models, enabled: body.enabled !== false,
          createdAt: existing ? existing.createdAt : Date.now(), note: body.note || '',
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
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/tokens' && req.method === 'POST') {
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const action = body.action;
      if (action === 'add') {
        if (!body.name) return json(res, 400, { error: '令牌名称不能为空' });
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
        const item = {
          id: JsonStore.genId('tk'), name: body.name,
          key: JsonStore.genTokenKey(), enabled: true,
          userId: user.id, // 令牌归属当前登录用户
          channelIds: Array.isArray(body.channelIds) ? body.channelIds : [],
          createdAt: Date.now(), note: body.note || '',
          quotaLimit, resetPeriod, expiresAt, usage: null,
          rpmLimit, tpmLimit,
        };
        store.mutate((d) => d.tokens.push(item));
        return json(res, 200, { ok: true, token: item }); // 完整 Key 仅此一次返回
      }
      if (action === 'delete') {
        const tk = data.tokens.find((t) => t.id === body.id && t.userId === user.id);
        if (!tk) return json(res, 404, { error: '令牌不存在或无权操作' });
        store.mutate((d) => {
          d.tokens = d.tokens.filter((t) => t.id !== body.id);
        });
        return json(res, 200, { ok: true });
      }
      if (action === 'toggle') {
        const tk = data.tokens.find((t) => t.id === body.id && t.userId === user.id);
        if (!tk) return json(res, 404, { error: '令牌不存在或无权操作' });
        store.mutate(() => {
          tk.enabled = !tk.enabled;
        });
        return json(res, 200, { ok: true, enabled: tk.enabled });
      }
      if (action === 'update') {
        const tk = data.tokens.find((t) => t.id === body.id && t.userId === user.id);
        if (!tk) return json(res, 404, { error: '令牌不存在或无权操作' });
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
        });
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/token-key' && req.method === 'GET') {
      const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id');
      const tk = data.tokens.find((t) => t.id === id && (isAdminUser || t.userId === user.id));
      if (!tk) return json(res, 404, { error: '令牌不存在或无权查看' });
      return json(res, 200, { key: tk.key });
    }

    if (p === '/admin/api/test-channel' && req.method === 'POST') {
      if (!needAdmin()) return;
      // 支持两种用法：{channelId} 测试已保存渠道；{baseUrl,type,apiKey} 测试未保存配置
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      let channel = body.channelId ? data.channels.find((c) => c.id === body.channelId) : null;
      if (!channel) channel = { baseUrl: body.baseUrl || '', type: body.type || 'openai', apiKey: body.apiKey || '' };
      if (!channel.baseUrl) return json(res, 400, { error: '缺少 baseUrl' });
      return json(res, 200, await testChannel(channel));
    }

    if (p === '/admin/api/test-channels' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      const ids = Array.isArray(body && body.ids) ? body.ids : null;
      const list = data.channels.filter((c) => !ids || ids.includes(c.id));
      const results = [];
      for (const ch of list) {
        const r = await testChannel(ch);
        results.push({ id: ch.id, name: ch.name, ...r });
      }
      return json(res, 200, { ok: true, results });
    }

    if (p === '/admin/api/cms' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const str = (v, max = 2000) => String(v === undefined || v === null ? '' : v).slice(0, max);
      if (body.action === 'save-settings') {
        const s = body.settings || {};
        store.mutate((d) => {
          d.cms.settings = {
            siteName: str(s.siteName, 60) || d.cms.settings.siteName,
            siteDescription: str(s.siteDescription, 200),
            announcement: {
              text: str(s.announcement && s.announcement.text, 200),
              linkLabel: str(s.announcement && s.announcement.linkLabel, 40),
              href: str(s.announcement && s.announcement.href, 300),
            },
            contact: {
              email: str(s.contact && s.contact.email, 100),
              phone: str(s.contact && s.contact.phone, 60),
              wechat: str(s.contact && s.contact.wechat, 100),
            },
            footer: { icp: str(s.footer && s.footer.icp, 100) },
          };
          d.meta.siteName = d.cms.settings.siteName;
        });
        return json(res, 200, { ok: true });
      }
      if (body.action === 'save-home') {
        const h = body.home || {};
        store.mutate((d) => {
          d.cms.home = {
            eyebrow: str(h.eyebrow, 80),
            title: str(h.title, 120),
            subtitle: str(h.subtitle, 400),
            primaryCta: { label: str(h.primaryCta && h.primaryCta.label, 30), href: str(h.primaryCta && h.primaryCta.href, 200) },
            secondaryCta: { label: str(h.secondaryCta && h.secondaryCta.label, 30), href: str(h.secondaryCta && h.secondaryCta.href, 200) },
          };
        });
        return json(res, 200, { ok: true });
      }
      if (body.action === 'save-faqs') {
        const list = Array.isArray(body.faqs) ? body.faqs : [];
        const faqs = list.slice(0, 50).map((f) => ({
          id: f.id || JsonStore.genId('faq'),
          question: str(f.question, 200),
          answer: str(f.answer, 2000),
        })).filter((f) => f.question);
        store.mutate((d) => { d.cms.faqs = faqs; });
        return json(res, 200, { ok: true, faqs });
      }
      if (body.action === 'save-insight') {
        const it = body.insight || {};
        const slug = str(it.slug, 80).trim().toLowerCase();
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return json(res, 400, { error: 'slug 只能用英文小写字母、数字和连字符' });
        if (!str(it.title, 120).trim()) return json(res, 400, { error: '标题不能为空' });
        const id = it.id || JsonStore.genId('in');
        store.mutate((d) => {
          const existing = d.cms.insights.find((x) => x.id === id);
          if (d.cms.insights.some((x) => x.slug === slug && x.id !== id)) return;
          const item = {
            id, slug,
            title: str(it.title, 120).trim(),
            date: str(it.date, 20).slice(0, 10),
            category: str(it.category, 40) || '指南',
            cover: str(it.cover, 200),
            summary: str(it.summary, 300),
            draft: Boolean(it.draft),
            body: str(it.body, 60000),
            createdAt: existing ? existing.createdAt : new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          if (existing) Object.assign(existing, item);
          else d.cms.insights.push(item);
        });
        return json(res, 200, { ok: true, id });
      }
      if (body.action === 'delete-insight') {
        store.mutate((d) => { d.cms.insights = d.cms.insights.filter((x) => x.id !== body.id); });
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: '未知 action' });
    }

    if (p === '/admin/api/cms/upload' && req.method === 'POST') {
      if (!needAdmin()) return;
      const body = await readJson();
      if (!body) return json(res, 400, { error: '非法 JSON' });
      const m = String(body.dataUrl || '').match(/^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return json(res, 400, { error: '仅支持 png/jpg/webp/gif 图片的 base64 上传' });
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 3 * 1024 * 1024) return json(res, 400, { error: '图片不能超过 3MB' });
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
      const base = String(body.filename || 'image').replace(/\.[a-zA-Z0-9]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'image';
      const name = `${base}-${Date.now().toString(36)}.${ext}`;
      try {
        const dir = path.join(__dirname, 'public', 'uploads');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name), buf);
      } catch (err) {
        return json(res, 500, { error: '保存失败: ' + err.message });
      }
      return json(res, 200, { ok: true, url: '/uploads/' + name });
    }

    if (p === '/admin/api/uploads' && req.method === 'GET') {
      if (!needAdmin()) return;
      let files = [];
      try {
        const dir = path.join(__dirname, 'public', 'uploads');
        files = fs.readdirSync(dir)
          .filter((f) => /\.(png|jpe?g|webp|gif)$/i.test(f))
          .map((f) => ({ name: f, url: '/uploads/' + f, size: fs.statSync(path.join(dir, f)).size }))
          .sort((a, b) => b.name.localeCompare(a.name));
      } catch { /* 目录不存在 */ }
      return json(res, 200, { files });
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
        store.mutate((d) => {
          const u = d.users.find((x) => x.id === targetId);
          u.quota += amount;
          d.quotaLogs.unshift({ time: new Date().toISOString(), type: '手动充值', amount, code: '', note: body.note || '', userId: targetId, targetUser: target.username });
          if (d.quotaLogs.length > 200) d.quotaLogs.length = 200;
        });
        return json(res, 200, { ok: true, userQuota: target.quota });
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
      return json(res, 200, buildUsageStats(scopeLogs()));
    }

    if (p === '/admin/api/export-logs' && req.method === 'GET') {
      const head = ['时间', '令牌', '用户', '模型', '渠道', '状态', '耗时ms', 'TTFTms', '输入Token', '输出Token', '费用额度', 'finish_reason', '尝试次数', '策略', '错误'];
      const escCsv = (v) => {
        const s = String(v === null || v === undefined ? '' : v);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const userName = (l) => {
        const t = data.tokens.find((x) => x.id === l.tokenId);
        const u = t && data.users.find((x) => x.id === t.userId);
        return u ? u.username : '';
      };
      const rows = scopeLogs().map((l) => [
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
        };
        store.mutate((d) => d.users.push(item));
        return json(res, 200, { ok: true, user: { id: item.id, username: item.username, role: item.role, quota: item.quota, disabled: false } });
      }
      const target = data.users.find((u) => u.id === body.id);
      if (!target) return json(res, 404, { error: '用户不存在' });
      if (action === 'toggle') {
        if (target.username === 'admin') return json(res, 400, { error: '不能停用初始管理员' });
        store.mutate(() => { target.disabled = !target.disabled; });
        return json(res, 200, { ok: true, disabled: target.disabled });
      }
      if (action === 'setQuota') {
        const amount = Math.max(0, Math.round(Number(body.quota) || 0));
        store.mutate(() => { target.quota = amount; });
        return json(res, 200, { ok: true, quota: target.quota });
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
  const { server, initialPassword, data, explicitAdminPassword } = createGateway();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[ai-gateway] 端口 ${port} 已被占用，请用环境变量换一个端口，例如: $env:PORT=3001; node server.js`);
      process.exit(1);
    }
    throw err;
  });
  server.listen(port, host, () => {
    console.log('==============================================================');
    console.log('  AI 聚合中转站已启动（学习用迷你 New-API）');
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
    console.log('  提示: 管理员可创建用户 / 生成邀请码 / 卡密充值，用户注册后可自助管理令牌');
    console.log('==============================================================');
  });
}
