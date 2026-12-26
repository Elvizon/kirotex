// 端到端冒烟测试：同一进程内启动 Mock 上游 + 网关，走完整链路验证。
// 运行：node test/smoke-test.mjs   （无需任何外部依赖、无需真实 API Key）
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockUpstream } from '../mock-upstream.js';
import { createGateway } from '../server.js';

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}${extra ? ' — ' + extra : ''}`);
  }
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// 找一个确定没有服务监听的端口（供故障转移测试）
function deadPort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function post(url, headers, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* 流式等场景 */ }
  return { status: res.status, headers: res.headers, data };
}

async function get(url, headers) {
  const res = await fetch(url, { headers: headers || {} });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

async function main() {
  console.log('== MinMaxAI 冒烟测试 ==');

  // 1. 启动 Mock 上游
  const mockServer = createMockUpstream();
  const mockPort = await listen(mockServer);
  console.log(`Mock 上游: http://127.0.0.1:${mockPort}/v1`);

  // 2. 启动网关（独立临时数据目录）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-gateway-test-'));
  const { server: gwServer, initialPassword } = createGateway({
    storePath: path.join(tmpDir, 'store.json'),
    adminPassword: 'test-admin-123',
  });
  const gwPort = await listen(gwServer);
  const GW = `http://127.0.0.1:${gwPort}`;
  console.log(`网关: ${GW}（初始密码: ${initialPassword}）`);

  // 3. 管理 API：未登录应 401
  let r = await get(`${GW}/admin/api/overview`);
  check('管理 API 未登录返回 401', r.status === 401);

  // 4. 登录拿 Cookie
  const login = await fetch(`${GW}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test-admin-123' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  check('管理员登录成功并下发 Cookie', login.status === 200 && cookie.startsWith('gwsess='));
  const admin = { Cookie: cookie };

  // 5. 添加渠道（连到 Mock 上游）
  r = await post(`${GW}/admin/api/channels`, admin, {
    action: 'add', name: '本地Mock', type: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-mock-upstream',
    models: ['mock-gpt-4o', 'mock-gpt-4o-mini', 'mock-fail'],
  });
  check('添加渠道成功', r.status === 200 && r.data.ok);
  const channelId = r.data.channel.id;
  const ovCh = await get(`${GW}/admin/api/overview`, admin);
  check('管理员 overview 仍返回渠道与模型厂商',
    ovCh.status === 200 && Array.isArray(ovCh.data.channels) && ovCh.data.channels.length >= 1 &&
    Array.isArray(ovCh.data.models) && ovCh.data.models.every((m) => typeof m.vendor === 'string'));
  const tsPreset = (ovCh.data.presets || []).find((p) => p.id === 'tokenshengsheng');
  check('内置省省AI预设并填入正确 Base URL',
    tsPreset && tsPreset.baseUrl === 'https://tokenshengsheng.com/v1' && tsPreset.type === 'openai' && tsPreset.needKey === true);
  r = await get(`${GW}/admin/api/channel-key?id=${channelId}`, admin);
  check('管理员可读取渠道完整 API Key', r.status === 200 && r.data.key === 'sk-mock-upstream');
  r = await post(`${GW}/admin/api/channels`, admin, { action: 'syncBilling', id: channelId });
  check('管理员可同步上游余额',
    r.status === 200 && r.data.billing && r.data.billing.ok && r.data.billing.reliable &&
    r.data.billing.limit === 100 && r.data.billing.usage === 25 && r.data.billing.remaining === 75);
  r = await post(`${GW}/admin/api/channels`, admin, {
    action: 'update', id: channelId, name: '本地Mock', type: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-mock-upstream',
    models: ['mock-gpt-4o', 'mock-gpt-4o-mini', 'mock-fail'],
    upstreamBalance: 123.45, upstreamCurrency: 'USD',
  });
  check('管理员可手动校准上游余额', r.status === 200 && r.data.channel.upstreamBalance === 123.45 && r.data.channel.upstreamCurrency === 'USD');

  // 6. 渠道连通性测试
  r = await post(`${GW}/admin/api/test-channel`, admin, { channelId });
  check('渠道认证测试返回上游模型列表',
    r.status === 200 && r.data.ok && r.data.models.includes('mock-gpt-4o'));
  r = await get(`${GW}/admin/api/overview`, admin);
  const testedChannel = r.data.channels.find((c) => c.id === channelId);
  check('渠道认证结果持久化为已认证', testedChannel && testedChannel.lastAuth && testedChannel.lastAuth.ok === true);
  r = await post(`${GW}/admin/api/test-channel`, admin, { baseUrl: GW, type: 'openai', apiKey: 'sk-test' });
  check('渠道测试不会把返回网页的 Base URL 误判为连通',
    r.status === 200 && r.data.ok === false && /不是有效的模型列表/.test(r.data.error || ''));

  // 7. 创建密钥
  r = await post(`${GW}/admin/api/tokens`, admin, { action: 'add', name: '测试密钥', channelIds: [] });
  check('创建密钥成功且 Key 以 sk- 开头', r.status === 200 && r.data.token.key.startsWith('sk-'));
  const tokenKey = r.data.token.key;
  const auth = { Authorization: 'Bearer ' + tokenKey };

  // 8. /v1/models 聚合
  r = await get(`${GW}/v1/models`, auth);
  const ids = (r.data.data || []).map((m) => m.id);
  check('/v1/models 返回聚合模型列表',
    r.status === 200 && ids.includes('mock-gpt-4o') && ids.includes('mock-gpt-4o-mini'));

  // 9. 无效 Key → 401
  r = await get(`${GW}/v1/models`, { Authorization: 'Bearer sk-wrong' });
  check('无效 API Key 返回 401', r.status === 401);

  // 10. 未知模型 → 404
  r = await post(`${GW}/v1/chat/completions`, auth, {
    model: 'not-exist-model', messages: [{ role: 'user', content: 'hi' }],
  });
  check('未接入模型返回 404', r.status === 404);

  // 11. 非流式对话（走 Mock 上游）
  r = await post(`${GW}/v1/chat/completions`, auth, {
    model: 'mock-gpt-4o', messages: [{ role: 'user', content: '你好，网关' }],
  });
  check('非流式对话成功且携带 usage',
    r.status === 200 && r.data.choices[0].message.content.includes('mock 回复') &&
    r.data.usage && r.data.usage.total_tokens === 12);

  // 12. 流式对话（SSE 透传）
  const streamRes = await fetch(`${GW}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({
      model: 'mock-gpt-4o', stream: true,
      messages: [{ role: 'user', content: '流式测试' }],
    }),
  });
  const sseText = await streamRes.text();
  // 按 SSE 协议解析：重组 delta.content，检查结尾 [DONE]
  const lines = sseText.split('\n').filter((l) => l.startsWith('data: '));
  let content = '';
  for (const l of lines) {
    const payload = l.slice(6).trim();
    if (payload === '[DONE]') continue;
    try {
      const obj = JSON.parse(payload);
      content += (obj.choices?.[0]?.delta?.content) || '';
    } catch { /* 跳过非 JSON 行 */ }
  }
  check('流式对话返回 SSE 数据且内容完整',
    streamRes.status === 200 &&
    lines[lines.length - 1].trim() === 'data: [DONE]' &&
    content === 'mock 回复：收到你的消息「流式测试」');
  check('流式响应末尾附带 usage', /"usage"\s*:\s*\{[^}]*"total_tokens"\s*:\s*12/.test(sseText));

  // 13. 故障转移：添加一个「坏渠道」（指向死端口），与好渠道共用同一模型
  const dead = await deadPort();
  r = await post(`${GW}/admin/api/channels`, admin, {
    action: 'add', name: '坏渠道(死端口)', type: 'openai',
    baseUrl: `http://127.0.0.1:${dead}/v1`, apiKey: 'sk-dead',
    models: ['mock-gpt-4o-mini'],
  });
  check('添加坏渠道成功', r.status === 200);
  const deadChannelId = r.data.channel.id;
  let worked = false;
  for (let i = 0; i < 4; i++) { // 轮询可能先命中好渠道或坏渠道，多试几次覆盖两种路径
    r = await post(`${GW}/v1/chat/completions`, auth, {
      model: 'mock-gpt-4o-mini', messages: [{ role: 'user', content: 'failover' }],
    });
    if (r.status === 200) worked = true;
  }
  check('坏渠道 + 好渠道共存时请求仍成功（故障转移）', worked);

  // 14. 停用好渠道后，同一模型只剩坏渠道 → 请求失败
  r = await post(`${GW}/admin/api/channels`, admin, { action: 'toggle', id: channelId });
  check('停用好渠道成功', r.status === 200 && r.data.enabled === false);
  r = await post(`${GW}/v1/chat/completions`, auth, {
    model: 'mock-gpt-4o-mini', messages: [{ role: 'user', content: 'failover' }],
  });
  check('全部渠道不可用时返回 502', r.status === 502);

  // 15. 日志与统计
  r = await get(`${GW}/admin/api/overview`, admin);
  const hasFailLog = r.data.logs.some((l) => !l.ok);
  const hasOkLog = r.data.logs.some((l) => l.ok && l.model === 'mock-gpt-4o');
  check('请求日志记录成功/失败', hasOkLog && hasFailLog);
  check('今日统计已累计', r.data.counters.requests > 0 && r.data.counters.promptTokens > 0);

  // 16. 密钥可停用
  const tkId = r.data.tokens.find((t) => t.name === '测试密钥').id;
  await post(`${GW}/admin/api/tokens`, admin, { action: 'toggle', id: tkId });
  const r2 = await get(`${GW}/v1/models`, auth);
  check('停用密钥后 API 返回 401', r2.status === 401);

  // 17. embeddings 透传（先恢复好渠道）
  await post(`${GW}/admin/api/channels`, admin, { action: 'toggle', id: channelId }); // 重新启用
  await post(`${GW}/admin/api/tokens`, admin, { action: 'toggle', id: tkId }); // 恢复密钥
  r = await post(`${GW}/v1/embeddings`, auth, { model: 'mock-gpt-4o', input: 'hello' });
  check('embeddings 接口透传成功', r.status === 200 && r.data.data && r.data.data[0].embedding);

  // 18. 主页可访问（公开落地页）+ 控制台入口 + 公开站点接口
  const home = await fetch(`${GW}/`);
  const homeHtml = await home.text();
  check('公开首页可访问',
    home.status === 200 && homeHtml.includes('MinMaxAI') && homeHtml.includes('brand-ai') &&
    homeHtml.includes('brand-word') && !homeHtml.includes('MinMax AI') &&
    !homeHtml.includes('<span class="brand-ai">AI</span>：统一的 AI 模型'));
  const consolePage = await fetch(`${GW}/console`);
  check('控制台入口 /console 可访问', consolePage.status === 200 && (await consolePage.text()).includes('控制台'));
  const pub = await get(`${GW}/api/public/site`);
  check('公开站点接口返回实时数据（模型/统计）',
    pub.status === 200 && pub.data.siteName && pub.data.stats.models >= 1 &&
    pub.data.models.some((m) => m.model === 'mock-gpt-4o') && !pub.data.models[0].apiKey);
  check('公开站点接口不暴露渠道，模型带厂商字段',
    pub.data.models.every((m) => !('channels' in m) && typeof m.vendor === 'string'));

  // ===== 新功能：额度 / 倍率计费 / 兑换码 / 站点设置 =====

  // 19. 额度清零 → 请求返回 402
  r = await post(`${GW}/admin/api/quota`, admin, { action: 'set', amount: 0 });
  check('额度设置为 0 成功', r.status === 200 && r.data.userQuota === 0);
  r = await post(`${GW}/v1/chat/completions`, auth, {
    model: 'mock-gpt-4o', messages: [{ role: 'user', content: 'quota test' }],
  });
  check('额度不足返回 402 insufficient_quota', r.status === 402 && r.data.error.code === 'insufficient_quota');

  // 20. 恢复额度，设置倍率并验证扣费
  await post(`${GW}/admin/api/quota`, admin, { action: 'set', amount: 10000 });
  r = await post(`${GW}/admin/api/pricing`, admin, { action: 'set', model: 'mock-gpt-4o', inputRatio: 2, outputRatio: 2 });
  check('设置模型倍率成功', r.status === 200);
  const ov1 = await get(`${GW}/admin/api/overview`, admin);
  const quotaBefore = ov1.data.quota;
  r = await post(`${GW}/v1/chat/completions`, auth, {
    model: 'mock-gpt-4o', messages: [{ role: 'user', content: '计费测试' }],
  });
  check('计费请求成功', r.status === 200);
  const ov2 = await get(`${GW}/admin/api/overview`, admin);
  // 7 prompt + 5 completion，倍率 2/2 → ceil((14+10)/100) = 1 额度
  check('按倍率扣除额度且统计累计',
    ov2.data.quota === quotaBefore - 1 && ov2.data.quotaUsedToday === ov1.data.quotaUsedToday + 1);

  // 21. 兑换码：生成 → 兑换 → 防重复使用
  r = await post(`${GW}/admin/api/redemptions`, admin, { action: 'generate', amount: 500, count: 2 });
  check('生成兑换码成功', r.status === 200 && r.data.items.length === 2);
  const code = r.data.items[0].code;
  const q1 = (await get(`${GW}/admin/api/overview`, admin)).data.quota;
  r = await post(`${GW}/admin/api/redeem`, admin, { code });
  check('兑换码充值成功', r.status === 200 && r.data.amount === 500);
  const q2 = (await get(`${GW}/admin/api/overview`, admin)).data.quota;
  check('额度增加 500', q2 === q1 + 500);
  r = await post(`${GW}/admin/api/redeem`, admin, { code: code.toLowerCase().replace(/-/g, '') });
  check('兑换码不可重复使用', r.status === 404);

  // 22. 站点名称与密钥 Key 查看
  r = await post(`${GW}/admin/api/settings`, admin, { action: 'setSiteName', siteName: '测试中转站' });
  check('修改站点名称成功', r.status === 200);
  const ov3 = await get(`${GW}/admin/api/overview`, admin);
  check('站点名称已生效', ov3.data.siteName === '测试中转站');
  const tkRow = ov3.data.tokens.find((t) => t.name === '测试密钥');
  r = await get(`${GW}/admin/api/token-key?id=${tkRow.id}`, admin);
  check('管理端可查看完整密钥 Key', r.status === 200 && r.data.key === tokenKey);

  // ===== P0 新功能：路由策略 / 密钥限额 / 日志字段 / 多维统计 / CSV / PII / 模型目录 =====

  // 23. 命名路由策略：failover 链（第一步 mock-fail 返回 500，回退第二步成功）
  r = await post(`${GW}/admin/api/policies`, admin, {
    action: 'add', name: 'test-chain', type: 'failover',
    steps: [{ model: 'mock-fail', weight: 1 }, { model: 'mock-gpt-4o', weight: 1 }],
  });
  check('创建路由策略成功', r.status === 200 && r.data.policy.steps.length === 2);
  const stRes = await fetch(`${GW}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ model: 'policy/test-chain', messages: [{ role: 'user', content: 'policy' }] }),
  });
  const stData = await stRes.json();
  check('policy/xxx 请求成功且透出服务头（含回退尝试次数）',
    stRes.status === 200 && stRes.headers.get('x-provider-served') &&
    stRes.headers.get('x-gateway-attempts') === '2' && stRes.headers.get('x-gateway-policy') === 'test-chain');
  check('策略出现在 /v1/models', (await get(`${GW}/v1/models`, auth)).data.data.some((m) => m.id === 'policy/test-chain'));

  // 24. 加权策略与全失败策略
  await post(`${GW}/admin/api/policies`, admin, {
    action: 'add', name: 'wchain', type: 'weighted',
    steps: [{ model: 'mock-gpt-4o', weight: 1 }, { model: 'mock-gpt-4o-mini', weight: 1 }],
  });
  const wRes = await fetch(`${GW}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ model: 'policy/wchain', messages: [{ role: 'user', content: 'w' }] }),
  });
  check('weighted 策略请求成功', wRes.status === 200);
  await post(`${GW}/admin/api/policies`, admin, {
    action: 'add', name: 'allfail', type: 'failover', steps: [{ model: 'mock-fail', weight: 1 }],
  });
  r = await post(`${GW}/v1/chat/completions`, auth, { model: 'policy/allfail', messages: [{ role: 'user', content: 'x' }] });
  check('策略全部失败返回 502', r.status === 502);

  // 25. 密钥限额：首次成功、第二次 429 结构化错误
  r = await post(`${GW}/admin/api/tokens`, admin, { action: 'add', name: '限额密钥', channelIds: [], quotaLimit: 1, resetPeriod: 'daily' });
  const limitedKey = r.data.token.key;
  const authL = { Authorization: 'Bearer ' + limitedKey };
  const rl1 = await post(`${GW}/v1/chat/completions`, authL, { model: 'mock-gpt-4o', messages: [{ role: 'user', content: '1' }] });
  const rl2 = await post(`${GW}/v1/chat/completions`, authL, { model: 'mock-gpt-4o', messages: [{ role: 'user', content: '2' }] });
  check('密钥限额：首次成功、第二次 429 结构化错误',
    rl1.status === 200 && rl2.status === 429 &&
    rl2.data.error.code === 'token_quota_exceeded' && rl2.data.error.metadata.limit_source === 'token_quota');

  // 26. 密钥过期
  r = await post(`${GW}/admin/api/tokens`, admin, { action: 'add', name: '过期密钥', channelIds: [], expiresAt: '2000-01-01T00:00:00' });
  const rm = await get(`${GW}/v1/models`, { Authorization: 'Bearer ' + r.data.token.key });
  check('过期密钥返回 401', rm.status === 401);

  // 27. 多维统计与 CSV 导出
  r = await get(`${GW}/admin/api/stats`, admin);
  check('多维统计：按模型/渠道聚合',
    r.status === 200 && r.data.byModel.some((x) => x.key === 'mock-gpt-4o' && x.requests >= 1) && r.data.byChannel.length >= 1 && r.data.byToken.length >= 1);
  const csvRes = await fetch(`${GW}/admin/api/export-logs`, { headers: admin });
  const csvText = await csvRes.text();
  // 注意：fetch text() 按规范剥掉 BOM，BOM 校验改用表头
  check('CSV 导出可用（表头 + 数据）',
    csvRes.status === 200 && csvText.includes('mock-gpt-4o') && csvText.includes('TTFTms') && csvText.startsWith('时间'));

  // 28. 日志新字段
  const ovNew = await get(`${GW}/admin/api/overview`, admin);
  const lastOk = ovNew.data.logs.find((l) => l.ok && l.model === 'mock-gpt-4o');
  check('日志含 TTFT/finish_reason/attempts 字段',
    lastOk && lastOk.ttftMs !== null && lastOk.ttftMs >= 0 && lastOk.finishReason === 'stop' && lastOk.attempts >= 1 && typeof lastOk.reqPreview === 'string');

  // 29. PII 脱敏落盘
  await post(`${GW}/v1/chat/completions`, auth, { model: 'mock-gpt-4o', messages: [{ role: 'user', content: '联系 test@example.com 或 13800138000' }] });
  await new Promise((res) => setTimeout(res, 300)); // 等防抖落盘
  const storeRaw = fs.readFileSync(path.join(tmpDir, 'store.json'), 'utf8');
  check('日志预览已脱敏（EMAIL/PHONE 占位符）',
    storeRaw.includes('[EMAIL]') && storeRaw.includes('[PHONE]') && !storeRaw.includes('test@example.com'));

  // 30. 模型目录页
  const cat = await fetch(`${GW}/models`);
  check('模型目录页可访问', cat.status === 200 && (await cat.text()).includes('模型目录'));
  const catalogRes = await fetch(`${GW}/api/public/model-catalog`);
  const catalog = await catalogRes.json();
  const sampleCatalogModel = Array.isArray(catalog.models) ? catalog.models[0] || {} : {};
  check('公开模型目录数据可访问且不含价格字段',
    catalogRes.status === 200 && Array.isArray(catalog.models) && catalog.models.length > 0 &&
    !('inputRatio' in sampleCatalogModel) && !('outputRatio' in sampleCatalogModel) &&
    !('model_ratio' in sampleCatalogModel) && !('completion_ratio' in sampleCatalogModel));

  // 30b. 前台：模型广场（原省钱计算器入口）/ Playground / 接入指南 / Cmd+K
  const homeText = await (await fetch(`${GW}/`)).text();
  check('首页导航含模型广场入口', homeText.includes('模型广场') && homeText.includes('href="/pricing"') && !homeText.includes('省钱计算器'));
  check('首页模型价格按厂商展示', homeText.includes('所属厂商') && !homeText.includes('所属渠道'));
  const pricingPage = await fetch(`${GW}/pricing`);
  const pricingText = await pricingPage.text();
  check('模型广场独立页面可访问', pricingPage.status === 200 && pricingText.includes('模型广场') && pricingText.includes('market-table'));
  const publicPricing = await get(`${GW}/api/public/pricing`);
  check('模型广场公开接口返回标准价',
    publicPricing.status === 200 && publicPricing.data.marketRatio === 1 && !publicPricing.data.loggedIn &&
    Array.isArray(publicPricing.data.models) && publicPricing.data.models.length >= 1 &&
    publicPricing.data.models.every((m) => typeof m.inputPriceYuan === 'number' && typeof m.outputPriceYuan === 'number'));
  const marketRes = await get(`${GW}/api/public/market-prices`);
  const marketData = marketRes.data;
  const marketClaude = marketData.models.find((m) => m.model === 'claude-fable-5-2');
  const marketGpt = marketData.models.find((m) => m.model === 'gpt-6.2-sol');
  const marketVideo = marketData.models.find((m) => m.model === 'MiniMax-H3');
  const marketCall = marketData.models.find((m) => m.model === 'gemini-2.5-flash-image');
  check('模型广场同步全部参考站价格并计算标准倍率',
    marketRes.status === 200 && marketData.config.multiplier === 3.35 &&
    Array.isArray(marketData.models) && marketData.models.length >= 100);
  check('模型广场公开接口不向客户下发汇率和折扣',
    !('exchangeRate' in marketData.config) && !('discount' in marketData.config) &&
    marketData.models.every((m) => !('groupRatio' in m)));
  check('模型广场按最低分组参考价换算人民币',
    marketClaude && Math.abs(marketClaude.usd.inputPerMillion - 5.6) < 1e-9 &&
    Math.abs(marketClaude.usd.outputPerMillion - 28) < 1e-9 &&
    Math.abs(marketClaude.cny.inputPerMillion - 18.76) < 1e-9 &&
    Math.abs(marketClaude.cny.outputPerMillion - 93.8) < 1e-9);
  check('模型广场保留阶梯价、按次和视频按秒价格',
    marketGpt && marketGpt.usd.tiers.length === 1 && Math.abs(marketGpt.usd.tiers[0].inputPerMillion - 2) < 1e-9 &&
    marketCall && marketCall.billing === 'call' && Math.abs(marketCall.cny.perCall - 0.13065) < 1e-9 &&
    marketVideo && marketVideo.billing === 'video' && Math.abs(marketVideo.cny.videoSecond['2K'] - 2.144) < 1e-9);
  check('模型广场返回可用令牌分组、标签与端点类型元数据',
    Array.isArray(marketData.groups) && marketData.groups.length >= 20 &&
    Array.isArray(marketData.vendors) && marketData.vendors.length >= 10 &&
    marketClaude && marketClaude.availableGroups.includes('Claude特价') &&
    marketClaude.tags.includes('对话') && marketClaude.tags.includes('缓存计费') &&
    marketClaude.supportedEndpointTypes.includes('anthropic') &&
    marketData.endpoints && marketData.endpoints.openai &&
    marketCall && marketCall.tags.includes('图像生成') &&
    marketVideo && marketVideo.tags.includes('视频生成'));
  const ovCatalog = await get(`${GW}/admin/api/overview`, admin);
  const ovCatalogClaude = ovCatalog.data.marketCatalog &&
    ovCatalog.data.marketCatalog.models.find((m) => m.model === 'claude-fable-5-2');
  check('管理员授权可用完整模型广场目录与筛选元数据',
    ovCatalog.status === 200 && ovCatalog.data.marketCatalog &&
    ovCatalog.data.marketCatalog.models.length === marketData.models.length &&
    ovCatalog.data.marketCatalog.groups.length >= 20 && ovCatalog.data.marketCatalog.endpoints.openai &&
    ovCatalogClaude && ovCatalogClaude.availableGroups.includes('Claude特价') &&
    ovCatalogClaude.tags.includes('对话') && !('groupRatio' in ovCatalogClaude));
  const consoleText = await (await fetch(`${GW}/console`)).text();
  check('控制台含 Playground 页面', consoleText.includes('page-playground') && consoleText.includes('多模型并排对比'));
  check('控制台含接入指南与 Cmd+K', consoleText.includes('第三方接入指南') && consoleText.includes('id="cmdk"') && consoleText.includes('骨架屏'));
  check('控制台含一键快速创建密钥按钮', consoleText.includes('id="btn-quick-token"') && consoleText.includes('一键快速创建'));
  check('访问密钥页包含 Base URL 字段与复制按钮',
    consoleText.includes('id="token-base-url"') && consoleText.includes('id="btn-copy-base-url"'));
  check('用户模型价格页按人民币生效价展示',
    consoleText.includes('id="pricing-title"') && consoleText.includes('模型价格（人民币）') && consoleText.includes('fmtCnyPerMillion'));
  check('用户授权界面包含模型广场筛选条件',
    ['ua-model-q', 'ua-filter-vendor', 'ua-filter-group', 'ua-filter-billing', 'ua-filter-tag', 'ua-filter-endpoint']
      .every((id) => consoleText.includes(`id="${id}"`)));
  check('控制台统一使用「密钥」命名', consoleText.includes('添加密钥') && !consoleText.includes('秘钥'));
  check('添加密钥弹窗默认内嵌模型广场选择器',
    ['tkm-q', 'tkm-filter-vendor', 'tkm-filter-group', 'tkm-filter-billing', 'tkm-filter-tag', 'tkm-filter-endpoint', 'tkm-select-visible', 'tkm-clear']
      .every((id) => consoleText.includes(`id="${id}"`)) && !consoleText.includes('btn-pick-tk-models'));
  check('添加密钥弹窗不显示可用资源配置（由管理员在用户管理中配置）',
    !consoleText.includes('id="tk-resource-section"') && !consoleText.includes('id="tk-channels"'));
  check('用户管理授权界面使用“可用资源”命名',
    consoleText.includes('<label>可用资源</label>') && !consoleText.includes('<label>令牌分组</label>'));

  // 30c. 全新数据文件 + 未设密码 → 随机初始密码可登录（跨机部署场景）
  const freshTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-gateway-fresh-'));
  const { server: freshServer, initialPassword: freshPwd } = createGateway({ storePath: path.join(freshTmp, 'store.json') });
  const freshPort = await listen(freshServer);
  const fl = await post(`http://127.0.0.1:${freshPort}/admin/api/login`, {}, { username: 'admin', password: freshPwd });
  check('全新启动随机初始密码可登录（未设置 ADMIN_PASSWORD）', fl.status === 200 && typeof freshPwd === 'string' && freshPwd.length >= 6);
  if (typeof freshServer.closeAllConnections === 'function') freshServer.closeAllConnections();
  freshServer.close();
  fs.rmSync(freshTmp, { recursive: true, force: true });

  // ===== 多用户 + 计费：邀请码注册 / 角色隔离 / 独立额度 / RPM 限流 =====

  // 31. 管理员生成邀请码 → 公开注册接口注册新用户（自动登录）
  r = await post(`${GW}/admin/api/invites`, admin, { action: 'generate', count: 1 });
  check('生成邀请码成功', r.status === 200 && r.data.items.length === 1);
  const inviteCode = r.data.items[0].code;
  const regRes = await fetch(`${GW}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-pass-1', inviteCode }),
  });
  const regData = await regRes.json();
  const userCookie = (regRes.headers.get('set-cookie') || '').split(';')[0];
  check('邀请码注册成功且自动登录', regRes.status === 200 && regData.username === 'alice' && userCookie.startsWith('gwsess='));
  const uadmin = { Cookie: userCookie };
  const reg2 = await fetch(`${GW}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bob', password: 'bob-pass-123', inviteCode }),
  });
  check('邀请码不可重复使用', reg2.status === 400);

  // 邀请码记录关联注册用户，删除用户时同步清理其邀请码信息
  r = await post(`${GW}/admin/api/invites`, admin, { action: 'generate', count: 1 });
  const inviteForDelete = r.data.items[0];
  const daveRes = await fetch(`${GW}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'dave', password: 'dave-pass-123', inviteCode: inviteForDelete.code }),
  });
  const daveData = await daveRes.json();
  check('新邀请码注册成功', daveRes.status === 200 && daveData.username === 'dave');
  let ovInv = await get(`${GW}/admin/api/overview`, admin);
  const dave = ovInv.data.users.find((u) => u.username === 'dave');
  check('邀请码记录关联注册用户',
    !!dave && ovInv.data.invites.some((iv) => iv.id === inviteForDelete.id && iv.usedById === dave.id));
  r = await post(`${GW}/admin/api/users`, admin, { action: 'delete', id: dave.id });
  check('删除用户成功', r.status === 200);
  ovInv = await get(`${GW}/admin/api/overview`, admin);
  check('删除用户后同步删除其邀请码记录',
    !ovInv.data.users.some((u) => u.username === 'dave') && !ovInv.data.invites.some((iv) => iv.id === inviteForDelete.id));
  const reuseRes = await fetch(`${GW}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'dave2', password: 'dave-pass-123', inviteCode: inviteForDelete.code }),
  });
  check('已删除用户的邀请码不可复用', reuseRes.status === 400);

  // 31b. 开放注册：无需邀请码，注册后需管理员审核通过才可登录
  const authConfig = await get(`${GW}/api/auth/config`);
  check('开放注册配置返回需管理员审核',
    authConfig.status === 200 && authConfig.data.registrationMode === 'open' && authConfig.data.requireApproval === true);
  const pendingRes = await fetch(`${GW}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'pending-user', password: 'pending-pass-1' }),
  });
  const pendingData = await pendingRes.json();
  check('无邀请码注册成功但进入待审核',
    pendingRes.status === 200 && pendingData.pendingApproval === true &&
    !(pendingRes.headers.get('set-cookie') || '').startsWith('gwsess='));
  r = await post(`${GW}/admin/api/login`, {}, { username: 'pending-user', password: 'pending-pass-1' });
  check('待审核账号不能登录', r.status === 403 && /审核/.test(r.data.error || ''));
  let ovPending = await get(`${GW}/admin/api/overview`, admin);
  const pending = ovPending.data.users.find((u) => u.username === 'pending-user');
  check('新注册账号默认授权全部资源与模型',
    pending && pending.pendingApproval === true && pending.allowedModels.length === 0 && pending.allowedChannelIds.length === 0);
  r = await post(`${GW}/admin/api/users`, admin, { action: 'approve', id: pending.id });
  check('管理员通过注册审核', r.status === 200 && r.data.pendingApproval === false);
  r = await post(`${GW}/admin/api/login`, {}, { username: 'pending-user', password: 'pending-pass-1' });
  check('审核通过后可登录', r.status === 200 && r.data.username === 'pending-user');
  ovPending = await get(`${GW}/admin/api/overview`, admin);
  check('管理员账号默认授权全部模型',
    ovPending.data.users.find((u) => u.username === 'admin').allowedModels.length === 0);
  const createdDefault = await post(`${GW}/admin/api/users`, admin, {
    action: 'add', username: 'defaultuser', password: 'default-pass-1',
  });
  check('管理员新建账号默认授权全部模型',
    createdDefault.status === 200 && createdDefault.data.user.allowedModels.length === 0 &&
    createdDefault.data.user.allowedChannelIds.length === 0 && createdDefault.data.user.pendingApproval === false);
  const rejectRes = await fetch(`${GW}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'reject-user', password: 'reject-pass-1' }),
  });
  const rejectData = await rejectRes.json();
  ovPending = await get(`${GW}/admin/api/overview`, admin);
  const rejectUser = ovPending.data.users.find((u) => u.username === 'reject-user');
  check('再次无邀请码注册进入待审核', rejectRes.status === 200 && rejectData.pendingApproval === true && rejectUser);
  r = await post(`${GW}/admin/api/users`, admin, { action: 'reject', id: rejectUser.id });
  ovPending = await get(`${GW}/admin/api/overview`, admin);
  check('管理员可拒绝待审核账号', r.status === 200 && !ovPending.data.users.some((u) => u.username === 'reject-user'));

  // 32. 普通用户无权访问管理接口
  r = await post(`${GW}/admin/api/channels`, uadmin, { action: 'toggle', id: channelId });
  check('普通用户访问渠道管理被拒（403）', r.status === 403);
  r = await get(`${GW}/admin/api/overview`, uadmin);
  check('普通用户 overview 返回本人信息', r.status === 200 && r.data.me.username === 'alice' && r.data.quota === 1000 && r.data.users === null);
  check('普通用户 overview 返回授权资源且不下发渠道配置',
    !('channels' in r.data) && Array.isArray(r.data.resources) && r.data.resources.length >= 1 &&
    r.data.resources.every((x) => !('baseUrl' in x) && !('apiKey' in x)) &&
    Array.isArray(r.data.models) && r.data.models.length >= 1 &&
    r.data.models.every((m) => !('channels' in m) && typeof m.vendor === 'string'));
  r = await get(`${GW}/admin/api/channel-key?id=${channelId}`, uadmin);
  check('普通用户无权读取渠道 API Key', r.status === 403);

  // 33. 用户创建自己的密钥并消耗独立额度
  r = await post(`${GW}/admin/api/tokens`, uadmin, { action: 'add', name: 'alice-密钥', channelIds: [], rpmLimit: 1 });
  check('用户创建密钥成功（含 RPM 限流）', r.status === 200 && r.data.token.rpmLimit === 1);
  const aliceKey = r.data.token.key;
  const aliceTokenId = r.data.token.id;
  r = await get(`${GW}/admin/api/overview`, admin);
  check('管理员密钥列表只显示管理员本人创建的密钥',
    r.data.tokens.every((t) => t.userId === r.data.me.id) && !r.data.tokens.some((t) => t.id === aliceTokenId));
  r = await get(`${GW}/admin/api/token-key?id=${aliceTokenId}`, admin);
  check('管理员不能查看普通用户的访问密钥 Key（404）', r.status === 404);
  r = await post(`${GW}/admin/api/tokens`, uadmin, { action: 'add', name: '跟随用户授权', channelIds: [], models: null });
  check('新密钥默认启用并跟随管理员配置的用户授权', r.status === 200 && r.data.token.enabled === true && r.data.token.channelIds.length === 0);
  const authAlice = { Authorization: 'Bearer ' + aliceKey };
  const ovA1 = await get(`${GW}/admin/api/overview`, uadmin);
  r = await post(`${GW}/v1/chat/completions`, authAlice, { model: 'mock-gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
  check('用户密钥请求成功', r.status === 200);
  check('普通用户密钥不返回渠道响应头', !r.headers.get('x-provider-served') && r.headers.get('x-gateway-attempts') === '1');
  const ovA2 = await get(`${GW}/admin/api/overview`, uadmin);
  check('扣费来自用户自己的额度池', ovA2.data.quota === ovA1.data.quota - 1);
  check('普通用户可查看自己的资源用量', ovA2.data.logs.length >= 1 && ovA2.data.logs.every((l) => typeof l.channelName === 'string'));

  // 33a. 管理员只授权令牌分组、不限模型时，模型目录与密钥白名单都受分组约束
  r = await post(`${GW}/admin/api/users`, admin, {
    action: 'setAccess', id: ovA2.data.me.id,
    allowedChannelIds: [deadChannelId], allowedModels: [],
  });
  check('管理员可只按令牌分组限制用户', r.status === 200 && r.data.allowedChannelIds.length === 1 && r.data.allowedModels.length === 0);
  r = await get(`${GW}/admin/api/overview`, uadmin);
  check('仅授权令牌分组时用户模型列表只含该分组模型',
    r.data.models.some((m) => m.model === 'mock-gpt-4o-mini') && !r.data.models.some((m) => m.model === 'mock-gpt-4o'));
  r = await post(`${GW}/admin/api/tokens`, uadmin, { action: 'add', name: '跨分组模型', channelIds: [], models: ['mock-gpt-4o'] });
  check('仅授权令牌分组时不能为分组外模型创建密钥', r.status === 403);
  r = await post(`${GW}/admin/api/tokens`, uadmin, { action: 'add', name: '分组内模型', channelIds: [], models: ['mock-gpt-4o-mini'] });
  check('仅授权令牌分组时可为分组内模型创建密钥', r.status === 200);

  // 33b. 管理员设置用户级资源/模型授权，并在路由、密钥创建和模型列表中生效
  r = await post(`${GW}/admin/api/users`, admin, {
    action: 'setAccess', id: ovA2.data.me.id,
    allowedChannelIds: [channelId], allowedModels: ['mock-gpt-4o'],
  });
  check('管理员可设置用户级资源与模型授权',
    r.status === 200 && r.data.allowedChannelIds.length === 1 && r.data.allowedModels[0] === 'mock-gpt-4o');
  r = await get(`${GW}/admin/api/overview`, uadmin);
  check('用户只看到被授权的资源和模型',
    r.data.resources.length === 1 && r.data.resources[0].id === channelId &&
    r.data.resources[0].models.length === 1 && r.data.resources[0].models[0] === 'mock-gpt-4o' &&
    r.data.models.length === 1 && r.data.models[0].model === 'mock-gpt-4o');
  r = await post(`${GW}/admin/api/tokens`, uadmin, { action: 'add', name: '未授权资源', channelIds: [deadChannelId] });
  check('密钥不再保存独立令牌分组，统一跟随用户授权', r.status === 200 && r.data.token.channelIds.length === 0);
  r = await post(`${GW}/admin/api/tokens`, uadmin, { action: 'add', name: '未授权模型', channelIds: [], models: ['mock-gpt-4o-mini'] });
  check('用户不能创建使用未授权模型的密钥', r.status === 403);
  r = await post(`${GW}/admin/api/tokens`, uadmin, { action: 'add', name: '授权范围密钥', channelIds: [], models: [] });
  check('用户可在授权范围内创建密钥', r.status === 200);
  const authScoped = { Authorization: 'Bearer ' + r.data.token.key };
  r = await get(`${GW}/v1/models`, authScoped);
  check('/v1/models 仅返回用户被授权的模型',
    r.status === 200 && r.data.data.some((m) => m.id === 'mock-gpt-4o') && !r.data.data.some((m) => m.id === 'mock-gpt-4o-mini'));
  r = await post(`${GW}/v1/chat/completions`, authScoped, { model: 'mock-gpt-4o-mini', messages: [{ role: 'user', content: 'unauthorized' }] });
  check('用户调用未授权模型返回 403', r.status === 403 && r.data.error && r.data.error.code === 'model_not_allowed');
  r = await post(`${GW}/v1/chat/completions`, authScoped, { model: 'mock-gpt-4o', messages: [{ role: 'user', content: 'authorized' }] });
  check('用户调用已授权模型成功', r.status === 200);

  // 34. RPM 限流：第二次请求触发 429
  r = await post(`${GW}/v1/chat/completions`, authAlice, { model: 'mock-gpt-4o', messages: [{ role: 'user', content: 'hi2' }] });
  check('RPM 限流返回 429 结构化错误', r.status === 429 && r.data.error.code === 'rate_limit_exceeded' && r.data.error.metadata.limit_source === 'rpm');

  // 35. 用户不能查看他人密钥
  const adminTk = (await get(`${GW}/admin/api/overview`, admin)).data.tokens.find((t) => t.name === '测试密钥');
  r = await get(`${GW}/admin/api/token-key?id=${adminTk.id}`, uadmin);
  check('普通用户无法查看他人密钥 Key（404）', r.status === 404);

  // 36. 兑换码绑定用户：alice 兑换后只有 alice 额度增加
  r = await post(`${GW}/admin/api/redemptions`, admin, { action: 'generate', amount: 500, count: 1 });
  const code2 = r.data.items[0].code;
  const ovA3 = await get(`${GW}/admin/api/overview`, uadmin);
  r = await post(`${GW}/admin/api/redeem`, uadmin, { code: code2 });
  check('用户兑换码充值成功', r.status === 200 && r.data.amount === 500);
  const ovA4 = await get(`${GW}/admin/api/overview`, uadmin);
  check('兑换只增加兑换者额度', ovA4.data.quota === ovA3.data.quota + 500);

  // 36b. 用户充值申请 → 管理员审核到账
  const beforeRecharge = (await get(`${GW}/admin/api/overview`, uadmin)).data.quota;
  r = await post(`${GW}/admin/api/recharge-requests`, uadmin, { action: 'create', amountYuan: 10, note: '测试充值' });
  const req1Id = r.data.request && r.data.request.id;
  check('用户可提交充值申请', r.status === 200 && r.data.request.status === 'pending' && r.data.request.quota === 1000);
  const ovReqUser = await get(`${GW}/admin/api/overview`, uadmin);
  check('用户可查看自己的充值申请', ovReqUser.data.rechargeRequests.some((x) => x.id === req1Id));
  r = await post(`${GW}/admin/api/recharge-requests`, uadmin, { action: 'approve', id: req1Id });
  check('普通用户不能审核充值申请', r.status === 403);
  r = await post(`${GW}/admin/api/recharge-requests`, admin, { action: 'approve', id: req1Id });
  check('管理员确认充值申请后到账', r.status === 200 && r.data.request.status === 'approved' && r.data.userQuota === beforeRecharge + 1000);
  const ovAfterReq = await get(`${GW}/admin/api/overview`, uadmin);
  check('充值到账后用户额度增加', ovAfterReq.data.quota === beforeRecharge + 1000);
  r = await post(`${GW}/admin/api/recharge-requests`, uadmin, { action: 'create', amountYuan: 5, note: '拒绝测试' });
  const req2Id = r.data.request.id;
  const beforeReject = (await get(`${GW}/admin/api/overview`, uadmin)).data.quota;
  r = await post(`${GW}/admin/api/recharge-requests`, admin, { action: 'reject', id: req2Id, note: '测试拒绝' });
  const afterReject = (await get(`${GW}/admin/api/overview`, uadmin)).data.quota;
  check('管理员拒绝充值申请不增加额度', r.status === 200 && r.data.request.status === 'rejected' && afterReject === beforeReject);
  check('审核结果对用户可见', (await get(`${GW}/admin/api/overview`, uadmin)).data.rechargeRequests.some((x) => x.id === req1Id && x.status === 'approved'));

  // 37. 管理员停用用户 → 其密钥立即失效
  const aliceId = ovA4.data.me.id;
  check('普通用户控制台可读取模型广场目录但不下发内部倍率',
    ovA4.data.marketCatalog && Array.isArray(ovA4.data.marketCatalog.models) &&
    ovA4.data.marketCatalog.models.every((m) => !('groupRatio' in m)));
  r = await post(`${GW}/admin/api/users`, admin, { action: 'toggle', id: aliceId });
  check('管理员停用用户成功', r.status === 200 && r.data.disabled === true);
  r = await post(`${GW}/v1/chat/completions`, authAlice, { model: 'mock-gpt-4o', messages: [{ role: 'user', content: 'hi3' }] });
  check('停用用户的密钥失效（401）', r.status === 401);
  // 恢复，避免影响清理
  await post(`${GW}/admin/api/users`, admin, { action: 'toggle', id: aliceId });

  // 31. 借鉴 RelaySwitch 的新增能力：公开状态 / 模型白名单 / 充值赠送
  r = await get(`${GW}/api/public/status`);
  check('公开服务状态接口可用（渠道/模型/状态）', r.status === 200 && typeof r.data.channels.total === 'number' && typeof r.data.models === 'number' && ['operational', 'degraded', 'no_channels'].includes(r.data.status));

  r = await post(`${GW}/admin/api/tokens`, admin, { action: 'add', name: '白名单密钥', channelIds: [], models: ['mock-gpt-4o'] });
  check('密钥支持模型白名单', r.status === 200 && Array.isArray(r.data.token.models) && r.data.token.models.includes('mock-gpt-4o'));
  const wlKey = r.data.token.key;
  r = await post(`${GW}/v1/chat/completions`, { Authorization: 'Bearer ' + wlKey }, { model: 'mock-gpt-4o-mini', messages: [{ role: 'user', content: 'x' }] });
  check('白名单外模型返回 403 model_not_allowed', r.status === 403 && r.data.error && r.data.error.code === 'model_not_allowed');
  r = await post(`${GW}/v1/chat/completions`, { Authorization: 'Bearer ' + wlKey }, { model: 'mock-gpt-4o', messages: [{ role: 'user', content: 'x' }] });
  check('白名单内模型正常调用', r.status === 200);

  const beforeQuota = (await get(`${GW}/admin/api/overview`, admin)).data.users.find((u) => u.id === aliceId).quota;
  r = await post(`${GW}/admin/api/quota`, admin, { action: 'add', amount: 100, bonus: 5, userId: aliceId, note: '套餐（含赠送）' });
  const afterQuota = (await get(`${GW}/admin/api/overview`, admin)).data.users.find((u) => u.id === aliceId).quota;
  check('充值含赠送按本金+赠送到账', r.status === 200 && afterQuota === beforeQuota + 105 && r.data.credited === 105 && r.data.bonus === 5);

  // 32. 概览 Analytics 聚合接口
  r = await get(`${GW}/admin/api/analytics?range=7d`, admin);
  check('analytics 7d 返回 7 个日桶和总量',
    r.status === 200 && r.data.range === '7d' && r.data.buckets.length === 7 &&
    r.data.totals && typeof r.data.totals.requests === 'number' && typeof r.data.totals.cost === 'number' &&
    r.data.buckets.every((b) => b.byModel && b.byChannel && b.byToken && typeof b.requests === 'number'));
  r = await get(`${GW}/admin/api/analytics?range=30d`, admin);
  check('analytics 支持近 30 天', r.status === 200 && r.data.range === '30d' && r.data.buckets.length === 30);
  r = await get(`${GW}/admin/api/analytics?range=month`, admin);
  check('analytics 支持本月范围', r.status === 200 && r.data.range === 'month' && r.data.buckets.length >= 1);
  r = await get(`${GW}/admin/api/analytics?range=7d`);
  check('analytics 需要登录', r.status === 401);

  // 38. 模型广场：客户专属倍率同时作用于展示价与实际扣费
  const ovBeforeMarket = await get(`${GW}/admin/api/overview`, admin);
  check('用户模型广场倍率默认标准价', ovBeforeMarket.data.users.find((u) => u.id === aliceId).marketRatio === 1);
  r = await post(`${GW}/admin/api/users`, admin, { action: 'setMarketRatio', id: aliceId, marketRatio: 0.8 });
  check('管理员可设置客户模型广场倍率', r.status === 200 && r.data.marketRatio === 0.8);
  r = await post(`${GW}/admin/api/users`, admin, { action: 'setMarketRatio', id: aliceId, marketRatio: -1 });
  check('非法模型广场倍率被拒绝', r.status === 400);
  const ovMarket = await get(`${GW}/admin/api/overview`, uadmin);
  check('用户控制台读取自己的模型广场倍率', ovMarket.data.me.marketRatio === 0.8);
  const pubAlice = await get(`${GW}/api/public/pricing`, uadmin);
  const alicePrice = pubAlice.data.models.find((m) => m.model === 'mock-gpt-4o');
  check('模型广场按客户倍率展示专属价',
    pubAlice.status === 200 && pubAlice.data.loggedIn && pubAlice.data.marketRatio === 0.8 &&
    alicePrice && Math.abs(alicePrice.inputPriceYuan - 160) < 1e-9 &&
    Math.abs(alicePrice.outputPriceYuan - 160) < 1e-9);
  r = await post(`${GW}/admin/api/pricing`, admin, { action: 'set', model: 'mock-gpt-4o', inputRatio: 10, outputRatio: 10 });
  check('管理员可设置模型基础倍率', r.status === 200 && r.data.ok);
  const pubAliceDiscounted = await get(`${GW}/api/public/pricing`, uadmin);
  const aliceDiscountedPrice = pubAliceDiscounted.data.models.find((m) => m.model === 'mock-gpt-4o');
  check('模型广场专属价 = 基础倍率 × 客户倍率',
    aliceDiscountedPrice && Math.abs(aliceDiscountedPrice.inputRatio - 8) < 1e-9 &&
    Math.abs(aliceDiscountedPrice.inputPriceYuan - 800) < 1e-9);
  const pubGuestAfter = await get(`${GW}/api/public/pricing`);
  const guestPriceAfter = pubGuestAfter.data.models.find((m) => m.model === 'mock-gpt-4o');
  check('客户专属倍率不影响其他访客',
    pubGuestAfter.data.marketRatio === 1 && guestPriceAfter && guestPriceAfter.inputPriceYuan === 1000);
  const beforeMarketQuota = (await get(`${GW}/admin/api/overview`, admin)).data.users.find((u) => u.id === aliceId).quota;
  r = await post(`${GW}/v1/chat/completions`, authScoped, { model: 'mock-gpt-4o', messages: [{ role: 'user', content: 'market ratio billing' }] });
  check('客户专属倍率请求成功', r.status === 200);
  const afterMarketQuota = (await get(`${GW}/admin/api/overview`, admin)).data.users.find((u) => u.id === aliceId).quota;
  check('实际扣费按客户专属倍率计算', afterMarketQuota === beforeMarketQuota - 1);
  await post(`${GW}/admin/api/pricing`, admin, { action: 'reset', model: 'mock-gpt-4o' });
  r = await post(`${GW}/admin/api/users`, admin, { action: 'setMarketRatio', id: aliceId, marketRatio: 1 });
  check('客户倍率可恢复标准价', r.status === 200 && r.data.marketRatio === 1);

  // 39. 模型广场全局汇率与折扣：倍率 = 汇率 × 折扣
  const ovMarketInfo = await get(`${GW}/admin/api/overview`, admin);
  check('控制台返回模型广场配置与同步状态',
    ovMarketInfo.data.market && ovMarketInfo.data.market.count >= 100 &&
    ovMarketInfo.data.market.exchangeRate === 6.7 && ovMarketInfo.data.market.discount === 0.5 &&
    ovMarketInfo.data.market.multiplier === 3.35);
  r = await post(`${GW}/admin/api/users`, admin, { action: 'setMarketRatio', id: aliceId, marketRatio: 0.5 });
  const marketAlice = await get(`${GW}/api/public/market-prices`, uadmin);
  const marketAliceClaude = marketAlice.data.models.find((m) => m.model === 'claude-fable-5-2');
  check('模型广场登录价叠加客户专属倍率',
    marketAlice.status === 200 && marketAlice.data.loggedIn && marketAlice.data.customerRatio === 0.5 &&
    marketAlice.data.effectiveMultiplier === 1.675 &&
    marketAliceClaude && Math.abs(marketAliceClaude.cny.inputPerMillion - 9.38) < 1e-9);
  const ovUserMarketInfo = await get(`${GW}/admin/api/overview`, uadmin);
  check('普通用户控制台不返回内部汇率和折扣',
    ovUserMarketInfo.data.market && !('exchangeRate' in ovUserMarketInfo.data.market) &&
    !('discount' in ovUserMarketInfo.data.market) && ovUserMarketInfo.data.market.multiplier === 3.35);
  r = await post(`${GW}/admin/api/pricing`, admin, { action: 'setMarketFormula', exchangeRate: 7, discount: 0.4 });
  check('管理员可调整模型广场汇率与折扣',
    r.status === 200 && r.data.config.exchangeRate === 7 && r.data.config.discount === 0.4 &&
    r.data.config.multiplier === 2.8);
  const marketAfterFormula = await get(`${GW}/api/public/market-prices`);
  const marketAfterClaude = marketAfterFormula.data.models.find((m) => m.model === 'claude-fable-5-2');
  check('模型广场价格随汇率与折扣实时变化',
    marketAfterFormula.data.config.multiplier === 2.8 &&
    marketAfterClaude && Math.abs(marketAfterClaude.cny.inputPerMillion - 15.68) < 1e-9);
  r = await post(`${GW}/admin/api/pricing`, admin, { action: 'setMarketFormula', exchangeRate: -1, discount: 0.5 });
  check('非法汇率被拒绝', r.status === 400);
  r = await post(`${GW}/admin/api/pricing`, admin, { action: 'setMarketFormula', exchangeRate: 6.7, discount: 0.5 });
  check('模型广场默认汇率和折扣可恢复', r.status === 200 && r.data.config.multiplier === 3.35);
  await post(`${GW}/admin/api/users`, admin, { action: 'setMarketRatio', id: aliceId, marketRatio: 1 });

  r = await post(`${GW}/admin/api/users`, admin, {
    action: 'setAccess', id: aliceId, allowedChannelIds: [], allowedModels: ['gemini-3.1-pro-preview'],
  });
  check('可为用户预授权尚未接入的模型广场模型',
    r.status === 200 && Array.isArray(r.data.allowedModels) && r.data.allowedModels.includes('gemini-3.1-pro-preview'));
  const alicePreauthorized = await get(`${GW}/admin/api/overview`, uadmin);
  check('未接入模型的预授权不会提前出现在当前可用模型列表',
    alicePreauthorized.status === 200 && !alicePreauthorized.data.models.some((m) => m.model === 'gemini-3.1-pro-preview'));
  await post(`${GW}/admin/api/users`, admin, { action: 'setAccess', id: aliceId, allowedChannelIds: [], allowedModels: [] });

  // “全选现有资源/模型”应等价于全部授权，后续新增资源也自动可见
  const ovAccessAll = await get(`${GW}/admin/api/overview`, admin);
  const allChannelIdsForAccess = ovAccessAll.data.channels.map((c) => c.id);
  const allModelNamesForAccess = [...new Set(ovAccessAll.data.channels.flatMap((c) => c.models || []))];
  r = await post(`${GW}/admin/api/users`, admin, {
    action: 'setAccess', id: aliceId,
    allowedChannelIds: allChannelIdsForAccess, allowedModels: allModelNamesForAccess,
  });
  check('全选现有资源与模型会归一为全部授权',
    r.status === 200 && Array.isArray(r.data.allowedChannelIds) && r.data.allowedChannelIds.length === 0 &&
    Array.isArray(r.data.allowedModels) && r.data.allowedModels.length === 0);

  // 40. 同一个上游账号只配置一次：全部模型模式（优先上游 /v1/models，失败用模型广场清单兜底）
  r = await post(`${GW}/admin/api/channels`, admin, {
    action: 'add', name: '全部模型-上游', type: 'openai', provider: 'custom',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-mock-upstream', allModels: true,
  });
  const allModelCh = r.data.channel || {};
  check('一个上游账号配置一次即可接入全部上游模型',
    r.status === 200 && allModelCh.allModels === true && allModelCh.modelSource === 'upstream' &&
    Array.isArray(allModelCh.models) && allModelCh.models.length === 2 && allModelCh.models.includes('mock-gpt-4o-mini'));
  const userWithAllAccess = await get(`${GW}/admin/api/overview`, uadmin);
  check('全部授权的用户账号自动看到新增的上游供应商资源',
    userWithAllAccess.status === 200 && Array.isArray(userWithAllAccess.data.resources) &&
    userWithAllAccess.data.resources.some((x) => x.id === allModelCh.id));
  r = await post(`${GW}/admin/api/channels`, admin, { action: 'syncModels', id: allModelCh.id });
  check('可刷新全部模型资源的上游模型清单',
    r.status === 200 && r.data.modelSource === 'upstream' && r.data.count === 2);
  r = await post(`${GW}/admin/api/channels`, admin, {
    action: 'add', name: '全部模型-模型广场兜底', type: 'openai', provider: 'custom',
    baseUrl: `http://127.0.0.1:${dead}/v1`, apiKey: 'sk-dead', allModels: true,
  });
  const fallbackCh = r.data.channel || {};
  check('上游模型拉取失败时使用模型广场清单兜底',
    r.status === 200 && fallbackCh.allModels === true && fallbackCh.modelSource === 'market' &&
    Array.isArray(fallbackCh.models) && fallbackCh.models.length >= 100 &&
    fallbackCh.models.includes('claude-fable-5-2') && Boolean(fallbackCh.modelsSyncError));
  const ovAllModels = await get(`${GW}/admin/api/overview`, admin);
  const refModel = ovAllModels.data.models.find((m) => m.model === 'claude-fable-5-2');
  check('全部模型接入的参考模型自动使用同步价格',
    refModel && refModel.pricingSource === 'reference' &&
    Math.abs(refModel.inputRatio - 5.6 * 3.35 / 100) < 1e-9);
  r = await get(`${GW}/v1/models`, auth);
  check('全部模型接入的模型会出现在 /v1/models',
    r.status === 200 && r.data.data.some((m) => m.id === 'claude-fable-5-2'));
  await post(`${GW}/admin/api/channels`, admin, { action: 'delete', id: allModelCh.id });
  await post(`${GW}/admin/api/channels`, admin, { action: 'delete', id: fallbackCh.id });

  // 清理（先断开 keep-alive 连接，避免进程退出时 libuv 断言）
  if (typeof mockServer.closeAllConnections === 'function') mockServer.closeAllConnections();
  if (typeof gwServer.closeAllConnections === 'function') gwServer.closeAllConnections();
  mockServer.close();
  gwServer.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('测试异常:', err);
  process.exit(1);
});
