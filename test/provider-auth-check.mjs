// 供应商平台认证检查（真实网络）：验证上游控制台账号可登录且账号状态为已认证/已启用。
// 使用方式（不在仓库中保存任何密码）：
//   $env:PROVIDER_777_ACCOUNT='账号'; $env:PROVIDER_777_PASSWORD='密码'
//   $env:PROVIDER_TSS_ACCOUNT='账号'; $env:PROVIDER_TSS_PASSWORD='密码'
//   node test/provider-auth-check.mjs

const providers = [
  {
    name: '7777777api.com',
    base: 'https://7777777api.com',
    accountEnv: 'PROVIDER_777_ACCOUNT',
    passwordEnv: 'PROVIDER_777_PASSWORD',
  },
  {
    name: 'tokenshengsheng.com',
    base: 'https://tokenshengsheng.com',
    accountEnv: 'PROVIDER_TSS_ACCOUNT',
    passwordEnv: 'PROVIDER_TSS_PASSWORD',
  },
];

const results = [];

function redact(value) {
  return String(value || '').replace(/eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]*/g, '[REDACTED]');
}

async function check777(base, account, password) {
  const login = await fetch(`${base}/api/user/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'MinMaxAI-auth-check/1.0' },
    body: JSON.stringify({ username: account, password }),
  });
  const loginJson = await login.json().catch(() => null);
  const accessToken = loginJson && loginJson.data && loginJson.data.access_token;
  if (login.status !== 200 || !accessToken) {
    return { ok: false, reason: `登录失败（HTTP ${login.status}）: ${redact(JSON.stringify(loginJson)).slice(0, 160)}` };
  }
  const self = await fetch(`${base}/api/user/self`, {
    headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'MinMaxAI-auth-check/1.0' },
  });
  const selfJson = await self.json().catch(() => null);
  if (self.status !== 200 || !selfJson || !selfJson.data || selfJson.data.email !== account) {
    return { ok: false, reason: `账号信息校验失败（HTTP ${self.status}）` };
  }
  return { ok: true, detail: `用户 ${selfJson.data.display_name || account} 已认证` };
}

async function checkTokenshengsheng(base, account, password) {
  const login = await fetch(`${base}/api/user/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'MinMaxAI-auth-check/1.0' },
    body: JSON.stringify({ username: account, password }),
  });
  const loginJson = await login.json().catch(() => null);
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const user = loginJson && loginJson.data;
  if (login.status !== 200 || !user || loginJson.success === false || !user.id) {
    return { ok: false, reason: `登录失败（HTTP ${login.status}）: ${redact(JSON.stringify(loginJson)).slice(0, 160)}` };
  }
  const self = await fetch(`${base}/api/user/self`, {
    headers: { Cookie: cookie, 'New-Api-User': String(user.id), 'User-Agent': 'MinMaxAI-auth-check/1.0' },
  });
  const selfJson = await self.json().catch(() => null);
  if (self.status !== 200 || !selfJson || !selfJson.data || selfJson.data.email !== account) {
    return { ok: false, reason: `账号信息校验失败（HTTP ${self.status}）` };
  }
  return { ok: true, detail: `用户 ${selfJson.data.display_name || account} 已认证（状态 ${user.status === 1 ? '启用' : user.status}）` };
}

for (const provider of providers) {
  const account = process.env[provider.accountEnv];
  const password = process.env[provider.passwordEnv];
  if (!account || !password) {
    results.push({ name: provider.name, ok: false, reason: `缺少环境变量 ${provider.accountEnv} / ${provider.passwordEnv}` });
    continue;
  }
  try {
    const result = provider.name === 'tokenshengsheng.com'
      ? await checkTokenshengsheng(provider.base, account, password)
      : await check777(provider.base, account, password);
    results.push({ name: provider.name, ...result });
  } catch (err) {
    results.push({ name: provider.name, ok: false, reason: String(err && err.message || err) });
  }
}

let failed = 0;
for (const result of results) {
  if (result.ok) {
    console.log(`[认证成功] ${result.name} · ${result.detail}`);
  } else {
    failed += 1;
    console.log(`[认证失败] ${result.name} · ${result.reason}`);
  }
}
console.log(`\n结果: 认证成功 ${results.length - failed} 个 / 认证失败 ${failed} 个`);
process.exit(failed ? 1 : 0);
