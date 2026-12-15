// 浏览器用户模拟（CDP 直驱无头 Edge，零依赖：Node 24 自带 WebSocket）
// 前置：需先以 --remote-debugging-port=9222 启动无头 Edge
// 运行：node tools/sim-browser.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, '..', 'screenshots');
const BASE = 'http://127.0.0.1:3000';
const CDP_PORT = process.env.CDP_PORT || '9222';
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- CDP 客户端 ----------
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
      } else if (m.method) {
        (this.listeners.get(m.method) || []).forEach((fn) => fn(m.params));
      }
    };
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  once(method, timeout = 15000) {
    return new Promise((resolve) => {
      const fn = (params) => { this.off(method, fn); resolve(params); };
      this.on(method, fn);
      setTimeout(() => { this.off(method, fn); resolve(null); }, timeout);
    });
  }
  on(method, fn) {
    const l = this.listeners.get(method) || [];
    l.push(fn);
    this.listeners.set(method, l);
  }
  off(method, fn) {
    this.listeners.set(method, (this.listeners.get(method) || []).filter((f) => f !== fn));
  }
}

async function connectCdp() {
  for (let i = 0; i < 30; i++) {
    try {
      // 优先找一个 page 级 target（Page/Runtime 域只在页面会话可用）
      let page = null;
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        page = list.find((t) => t.type === 'page');
      } catch { /* 忽略 */ }
      if (!page) {
        // 没有页面目标则新建一个
        const created = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
        page = created;
      }
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      return new CDP(ws);
    } catch { await sleep(1000); }
  }
  throw new Error('无法连接 CDP 端点（Chrome 是否已启动？）');
}

async function goto(cdp, url) {
  const loaded = cdp.once('Page.loadEventFired');
  await cdp.send('Page.navigate', { url });
  await loaded;
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('页面脚本异常: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text));
  return r.result && r.result.value;
}

async function shot(cdp, name, full = false) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full });
  const file = path.join(OUT, name);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  console.log('  [截图]', name);
}

// 原生 value setter + input 事件（模拟真实键入，兼容 input/textarea）
const SETVAL = (sel, v) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`;

async function main() {
  const cdp = await connectCdp();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const errors = [];
  cdp.on('Runtime.exceptionThrown', (p) => errors.push('PAGEERR ' + String(p.exceptionDetails && p.exceptionDetails.text).slice(0, 200)));

  console.log('== 1. 访客：打开首页 ==');
  await goto(cdp, BASE + '/');
  await sleep(1200);
  await shot(cdp, '01-访客-首页.png', true);
  await evaluate(cdp, `document.querySelector('a[href="#savings"]')?.scrollIntoView(); true`);
  await sleep(600);
  await shot(cdp, '02-访客-省钱计算器.png', true);

  console.log('== 2. 访客：模型目录与详情抽屉 ==');
  await goto(cdp, BASE + '/models');
  await sleep(900);
  await shot(cdp, '03-访客-模型目录.png', true);
  await evaluate(cdp, `document.querySelector('.model-row:not(.head)')?.click(); true`);
  await sleep(600);
  await shot(cdp, '04-访客-模型详情抽屉.png');
  await evaluate(cdp, `document.querySelector('#mask')?.click(); true`);
  await sleep(300);

  console.log('== 3. 管理员登录 ==');
  await goto(cdp, BASE + '/console');
  await sleep(900);
  await shot(cdp, '05-控制台-登录页.png');
  await evaluate(cdp, SETVAL('#login-user', 'admin'));
  await evaluate(cdp, SETVAL('#login-pwd', 'admin123'));
  await evaluate(cdp, `document.querySelector('#btn-login').click(); true`);
  await sleep(1600);
  await shot(cdp, '06-管理员-概览.png', true);

  console.log('== 4. 管理员：令牌页与创建弹窗 ==');
  await evaluate(cdp, `document.querySelector('nav a[data-page="tokens"]').click(); true`);
  await sleep(700);
  await shot(cdp, '07-管理员-令牌页.png');
  await evaluate(cdp, `document.querySelector('#btn-add-token').click(); true`);
  await sleep(500);
  await shot(cdp, '08-令牌创建弹窗.png');
  await evaluate(cdp, `document.querySelector('#modal-token-add .modal-x').click(); true`);
  await sleep(300);

  console.log('== 5. 管理员：Playground 并排对比 ==');
  await evaluate(cdp, `document.querySelector('nav a[data-page="playground"]').click(); true`);
  await sleep(700);
  await shot(cdp, '09-管理员-Playground.png');
  await evaluate(cdp, SETVAL('#pg-prompt', '用一句话介绍什么是 AI 聚合网关'));
  await evaluate(cdp, `(() => { const c = document.querySelectorAll('.pg-chk'); c[0]?.click(); c[1]?.click(); return c.length; })()`);
  await evaluate(cdp, `document.querySelector('#btn-pg-send').click(); true`);
  await sleep(4000);
  await shot(cdp, '10-管理员-Playground结果.png', true);

  console.log('== 6. 管理员：生成邀请码 ==');
  await evaluate(cdp, `document.querySelector('nav a[data-page="invites"]').click(); true`);
  await sleep(700);
  await shot(cdp, '11-管理员-邀请码页.png');
  await evaluate(cdp, SETVAL('#iv-count', '1'));
  await evaluate(cdp, `document.querySelector('#btn-gen-invites').click(); true`);
  await sleep(1000);
  const code = await evaluate(cdp, `document.querySelector('#invite-new-list code')?.textContent.trim() || ''`);
  console.log('  邀请码:', code);

  console.log('== 7. 退出登录 → 新用户邀请码注册 ==');
  await evaluate(cdp, `document.querySelector('#btn-logout').click(); true`);
  await sleep(1000);
  await shot(cdp, '12-登录页-含注册入口.png');
  await evaluate(cdp, `document.querySelector('#link-register').click(); true`);
  await sleep(400);
  await shot(cdp, '13-注册表单.png');
  const uname = 'visitor' + String(Date.now() % 100000);
  await evaluate(cdp, SETVAL('#reg-user', uname));
  await evaluate(cdp, SETVAL('#reg-pwd', 'visitor-pass-1'));
  await evaluate(cdp, SETVAL('#reg-pwd2', 'visitor-pass-1'));
  await evaluate(cdp, SETVAL('#reg-invite', code));
  await evaluate(cdp, `document.querySelector('#btn-register').click(); true`);
  await sleep(1600);
  await shot(cdp, '14-新用户-概览.png', true);
  const hasAdminNav = await evaluate(cdp, `document.querySelectorAll('nav a[data-page="channels"]').length`);
  console.log('  新用户侧边栏含渠道管理:', Boolean(hasAdminNav), '(应为 false)');

  console.log('== 8. 新用户：创建自己的令牌（UI 全流程） ==');
  await evaluate(cdp, `document.querySelector('nav a[data-page="tokens"]').click(); true`);
  await sleep(700);
  await evaluate(cdp, `document.querySelector('#btn-add-token').click(); true`);
  await sleep(500);
  await evaluate(cdp, SETVAL('#tk-name', uname + ' 的令牌'));
  await evaluate(cdp, `document.querySelector('#btn-save-token').click(); true`);
  await sleep(1000);
  await shot(cdp, '15-新用户-令牌Key仅显示一次.png');
  await evaluate(cdp, `document.querySelector('#modal-token-created .btn.primary')?.click(); true`);
  await sleep(500);

  console.log('== 9. 新用户：Playground 真实对话（计费） ==');
  await evaluate(cdp, `document.querySelector('nav a[data-page="playground"]').click(); true`);
  await sleep(700);
  await evaluate(cdp, `document.querySelectorAll('.pg-chk')[0]?.click(); true`);
  await evaluate(cdp, SETVAL('#pg-prompt', '你好，请做一段 30 字以内的自我介绍'));
  await evaluate(cdp, `document.querySelector('#btn-pg-send').click(); true`);
  await sleep(4000);
  await shot(cdp, '16-新用户-Playground结果.png', true);

  console.log('== 10. Cmd+K 命令面板 ==');
  await evaluate(cdp, `openCmk(); true`);
  await sleep(400);
  await evaluate(cdp, SETVAL('#cmdk-input', 'play'));
  await sleep(400);
  await shot(cdp, '17-命令面板.png');
  await evaluate(cdp, `closeCmk(); true`);

  console.log('== 11. 使用明细（新用户视角） ==');
  await evaluate(cdp, `document.querySelector('nav a[data-page="logs"]').click(); true`);
  await sleep(700);
  await shot(cdp, '18-新用户-使用明细.png');

  console.log('\n页面异常:', errors.length ? errors.join('\n') : '无');
  console.log('注册的用户名:', uname);
  await cdp.send('Browser.close').catch(() => {});
  console.log('SIM DONE');
  process.exit(0);
}

main().catch((e) => { console.error('SIM FAIL:', e); process.exit(1); });
