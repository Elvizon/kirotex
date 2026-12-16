// 新设计（Requesty → Apple/Vercel 浅色）浏览器验证：渲染/字体/比例/交互/JS 错误 + 截图
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, '..', 'screenshots', 'light-design');
fs.mkdirSync(OUT, { recursive: true });
const BASE = 'http://127.0.0.1:3000';
const PORT = process.env.CDP_PORT || '9226';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
      } else if (m.method) (this.listeners.get(m.method) || []).forEach((fn) => fn(m.params));
    };
  }
  send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++this.id; this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  on(method, fn) { const l = this.listeners.get(method) || []; l.push(fn); this.listeners.set(method, l); }
  once(method, timeout = 20000) {
    return new Promise((resolve) => {
      const fn = (p) => { this.listeners.set(method, (this.listeners.get(method) || []).filter((f) => f !== fn)); resolve(p); };
      this.on(method, fn); setTimeout(() => resolve(null), timeout);
    });
  }
}
async function connect() {
  for (let i = 0; i < 30; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (!page) { await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' }); await sleep(500); continue; }
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      return new CDP(ws);
    } catch { await sleep(800); }
  }
  throw new Error('无法连接 CDP');
}
async function goto(cdp, url) { const loaded = cdp.once('Page.loadEventFired'); await cdp.send('Page.navigate', { url }); await loaded; await sleep(1200); }
async function ev(cdp, exp) {
  const r = await cdp.send('Runtime.evaluate', { expression: exp, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('页面异常: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text).slice(0, 300));
  return r.result && r.result.value;
}
async function shot(cdp, name, full = false) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full });
  fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
  console.log('  [截图]', name);
}
const SETVAL = (sel, v) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`;

async function main() {
  const cdp = await connect();
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const errs = [];
  cdp.on('Runtime.exceptionThrown', (p) => errs.push('PAGEERR ' + String(p.exceptionDetails && (p.exceptionDetails.exception && p.exceptionDetails.exception.description || p.exceptionDetails.text)).slice(0, 200)));
  cdp.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') errs.push('CONSOLE ' + (p.args || []).map((a) => a.value || a.description || '').join(' ').slice(0, 200)); });
  const results = {};
  const check = (name, ok, extra) => { results[name] = { ok: !!ok }; console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : ' — ' + JSON.stringify(extra))); };

  /* ---------- 首页 ---------- */
  await goto(cdp, BASE + '/');
  const info = await ev(cdp, `(async () => {
    await document.fonts.ready;
    const mr = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height), ratio: +(b.width / b.height).toFixed(2) }; };
    return {
      fonts: { geist: document.fonts.check('600 16px Geist'), geistMono: document.fonts.check('16px "Geist Mono"') },
      bodyFont: getComputedStyle(document.body).fontFamily,
      bg: getComputedStyle(document.body).backgroundColor,
      color: getComputedStyle(document.body).color,
      h1Size: getComputedStyle(document.querySelector('.hero h1')).fontSize,
      h1Weight: getComputedStyle(document.querySelector('.hero h1')).fontWeight,
      h1LS: getComputedStyle(document.querySelector('.hero h1')).letterSpacing,
      headerH: Math.round(document.querySelector('.site-header').getBoundingClientRect().height),
      heroMock: mr('.mock-hero'),
      visualCards: [...document.querySelectorAll('.visual-card')].slice(0, 3).map((el) => { const b = el.getBoundingClientRect(); return +(b.width / b.height).toFixed(2); }),
      logoAnimation: getComputedStyle(document.querySelector('.logo-track')).animationName,
      logoDuration: getComputedStyle(document.querySelector('.logo-track')).animationDuration,
      logoItems: document.querySelectorAll('.logo-track .logo-item').length,
      logoItemH: Math.round(document.querySelector('.logo-item').getBoundingClientRect().height),
      priceRows: document.querySelectorAll('#price-rows tr').length,
      firstChannelText: (document.querySelector('#price-rows tr td:nth-child(2)') || {}).textContent || '',
      calcOfficial: (document.querySelector('#calc-official') || {}).textContent,
      calcOurs: (document.querySelector('#calc-ours') || {}).textContent,
      statsCounts: [...document.querySelectorAll('[data-count]')].map((e) => e.textContent),
      marqueeExact: document.querySelectorAll('.logo-track .logo-item').length === 20,
      sections: [...document.querySelectorAll('main section')].length,
      pageHeight: document.documentElement.scrollHeight,
    };
  })()`);
  check('Geist / Geist Mono 字体加载成功', info.fonts.geist && info.fonts.geistMono, info.fonts);
  check('浅色主题应用（白底深字）', info.bg === 'rgb(255, 255, 255)' && info.color === 'rgb(10, 10, 10)', { bg: info.bg, color: info.color });
  check('Hero 标题排版（Requesty 规格：700 字重 / 紧字距）', info.h1Weight === '700' && parseFloat(info.h1LS) < 0, { size: info.h1Size, weight: info.h1Weight, ls: info.h1LS });
  check('导航高度 56px（对齐 Requesty）', info.headerH === 56, info.headerH);
  check('Hero Mockup 比例 1.95（对齐 Requesty 1198×614）', info.heroMock && Math.abs(info.heroMock.ratio - 1.95) < 0.12, info.heroMock);
  check('功能视觉卡比例 1.65 / 0.96（对齐 Requesty）', info.visualCards[0] > 1.4 && info.visualCards[0] < 1.9 && info.visualCards[2] > 0.8 && info.visualCards[2] < 1.15, info.visualCards);
  check('Logo 墙（30s 无限滚动 / 24px 高 / 循环两组）', info.logoAnimation === 'logo-scroll' && info.logoDuration === '30s' && info.logoItemH === 24 && info.marqueeExact, { anim: info.logoAnimation, dur: info.logoDuration, h: info.logoItemH, items: info.logoItems });
  check('实时价格表 & 渠道列显示正确', info.priceRows >= 1 && /渠道|DeepSeek|deepseek|mock|本地|备用/.test(info.firstChannelText) && !/undefined/.test(info.firstChannelText), { rows: info.priceRows, ch: info.firstChannelText });
  check('省钱计算器实时计算', /\d/.test(info.calcOfficial || '') && /\d/.test(info.calcOurs || ''), { official: info.calcOfficial, ours: info.calcOurs });
  await shot(cdp, '01-home-hero.png');
  await shot(cdp, '02-home-full.png', true);

  // 优势：计算器交互
  await ev(cdp, `(() => { const el = document.querySelector('#calc-in'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, '500'); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(300);
  const calcAfter = await ev(cdp, `document.querySelector('#calc-official').textContent`);
  check('计算器修改用量后结果刷新', calcAfter !== info.calcOfficial, { before: info.calcOfficial, after: calcAfter });

  /* ---------- 模型目录 ---------- */
  await goto(cdp, BASE + '/models');
  const models = await ev(cdp, `({ rows: document.querySelectorAll('.model-row:not(.head)').length, title: document.title, font: getComputedStyle(document.body).fontFamily, bg: getComputedStyle(document.body).backgroundColor, drawer: !!document.querySelector('.drawer') })`);
  check('模型目录渲染 + 浅色 + Geist', models.rows >= 1 && models.bg === 'rgb(255, 255, 255)' && /Geist/.test(models.font), models);
  await ev(cdp, `document.querySelector('.model-row:not(.head)').click(); true`);
  await sleep(500);
  const drawer = await ev(cdp, `({ open: document.querySelector('.drawer').classList.contains('open'), name: document.querySelector('#d-model').textContent, curl: (document.querySelector('.drawer-curl')||{}).textContent.slice(0, 30) })`);
  check('模型详情抽屉可打开（含调用示例）', drawer.open && drawer.name && drawer.curl.includes('curl'), drawer);
  await shot(cdp, '03-models-drawer.png');
  await ev(cdp, `document.querySelector('.drawer-x').click(); true`);

  /* ---------- 控制台 ---------- */
  await goto(cdp, BASE + '/console');
  const login = await ev(cdp, `({ font: getComputedStyle(document.body).fontFamily, card: !!document.querySelector('.login-card'), bg: getComputedStyle(document.body).backgroundColor })`);
  check('控制台登录页浅色 / Geist', login.card && /Geist/.test(login.font), login);
  await shot(cdp, '04-console-login.png');
  await ev(cdp, SETVAL('#login-user', 'admin'));
  await ev(cdp, SETVAL('#login-pwd', 'admin123'));
  await ev(cdp, `document.querySelector('#btn-login').click(); true`);
  await sleep(1800);
  const ov = await ev(cdp, `({ app: !document.querySelector('#app').classList.contains('hidden'), cards: document.querySelectorAll('#page-overview .card').length, charts: document.querySelectorAll('canvas').length, nav: document.querySelectorAll('nav a').length, sidebarBg: getComputedStyle(document.querySelector('aside')).backgroundColor, mainBg: getComputedStyle(document.querySelector('main')).backgroundColor, font: getComputedStyle(document.body).fontFamily, activeNav: document.querySelectorAll('nav a.active').length })`);
  check('登录后概览渲染（卡片/图表/导航）', ov.app && ov.cards >= 4 && ov.charts >= 2 && ov.nav >= 10 && ov.activeNav >= 1, ov);
  check('控制台浅色布局（白侧栏 + 浅灰主区）', ov.sidebarBg === 'rgb(255, 255, 255)' && ov.mainBg === 'rgb(250, 250, 250)', { sidebar: ov.sidebarBg, main: ov.mainBg });
  await shot(cdp, '05-console-overview.png', true);
  // 遍历页面
  const pages = ['pricing', 'tokens', 'playground', 'redeem', 'recharge', 'logs', 'channels', 'policies', 'users', 'invites', 'docs', 'settings'];
  for (const pg of pages) { await ev(cdp, `document.querySelector('nav a[data-page="${pg}"]').click(); true`); await sleep(180); }
  const navOk = await ev(cdp, `({ sel: document.querySelector('nav a.active') && document.querySelector('nav a.active').dataset.page, visible: document.querySelectorAll('.page:not(.hidden)').length })`);
  check('控制台 12 个子页面均可切换', navOk.sel === 'settings' && navOk.visible === 1, navOk);
  await ev(cdp, `document.querySelector('nav a[data-page="channels"]').click(); true`); await sleep(300);
  const ch = await ev(cdp, `({ table: !!document.querySelector('#channel-table table'), head: (document.querySelector('#page-channels h3') || {}).textContent })`);
  check('渠道管理页正常（表格视图）', ch.table || ch.head, ch);
  await shot(cdp, '06-console-channels.png');
  await ev(cdp, `document.querySelector('nav a[data-page="playground"]').click(); true`); await sleep(300);
  await shot(cdp, '07-console-playground.png');
  await ev(cdp, `document.querySelector('nav a[data-page="overview"]').click(); true`); await sleep(200);
  await ev(cdp, `openCmk(); true`); await sleep(300);
  const cmdk = await ev(cdp, `!document.querySelector('#cmdk').classList.contains('hidden') && document.querySelectorAll('.cmdk-item').length`);
  check('Cmd+K 命令面板可用', !!cmdk, cmdk);
  await shot(cdp, '08-console-cmdk.png');
  await ev(cdp, `closeCmk(); true`);

  check('页面无 JS 异常', errs.length === 0, errs.slice(0, 3));
  console.log('\n截图目录:', OUT);
  const pass = Object.values(results).filter((x) => x.ok).length;
  console.log('RESULT: pass=' + pass + ' fail=' + (Object.keys(results).length - pass));
  await cdp.send('Browser.close').catch(() => {});
  process.exit(0);
}
main().catch((e) => { console.error('UI CHECK FAIL:', e); process.exit(1); });
