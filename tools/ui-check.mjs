// UI 改动浏览器验证：CDP 直驱无头 Chrome，检查页面渲染/交互/JS 错误并截图
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, '..', 'screenshots', 'ui-check');
fs.mkdirSync(OUT, { recursive: true });
const BASE = 'http://127.0.0.1:3000';
const PORT = process.env.CDP_PORT || '9224';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
      } else if (m.method) (this.listeners.get(m.method) || []).forEach((fn) => fn(m.params));
    };
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => { const id = ++this.id; this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  on(method, fn) { const l = this.listeners.get(method) || []; l.push(fn); this.listeners.set(method, l); }
  once(method, timeout = 15000) {
    return new Promise((resolve) => {
      const fn = (p) => { this.listeners.set(method, (this.listeners.get(method) || []).filter((f) => f !== fn)); resolve(p); };
      this.on(method, fn);
      setTimeout(() => resolve(null), timeout);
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
async function goto(cdp, url) { const loaded = cdp.once('Page.loadEventFired'); await cdp.send('Page.navigate', { url }); await loaded; await sleep(900); }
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
  const errs = [];
  cdp.on('Runtime.exceptionThrown', (p) => errs.push('PAGEERR ' + String(p.exceptionDetails && p.exceptionDetails.text).slice(0, 200)));
  cdp.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') errs.push('CONSOLE ' + (p.args || []).map((a) => a.value || a.description || '').join(' ').slice(0, 200)); });
  const results = {};
  const check = (name, ok, extra) => { results[name] = { ok: !!ok, extra: extra === undefined ? '' : extra }; console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : ' — ' + JSON.stringify(extra))); };

  await goto(cdp, BASE + '/');
  const home = await ev(cdp, `(() => ({
    title: document.title,
    hero: (document.querySelector('#hero-title')||{}).textContent,
    heroSvgShapes: document.querySelectorAll('#hero-svg *').length,
    navLinks: document.querySelectorAll('.site-nav a').length,
    priceRows: document.querySelectorAll('#price-rows tr').length,
    faq: document.querySelectorAll('#faq-list details').length,
    insights: document.querySelectorAll('#insight-cards a').length,
    btnPillRadius: getComputedStyle(document.querySelector('.btn-pill')).borderRadius,
    font: getComputedStyle(document.body).fontFamily,
    bg: getComputedStyle(document.body).backgroundColor
  }))()`);
  check('首页渲染：Hero/价格表/FAQ/洞察/插画', home.hero && home.heroSvgShapes > 10 && home.priceRows >= 1 && home.faq >= 3 && home.insights >= 1, home);
  check('胶囊按钮圆角与字体已应用', String(home.btnPillRadius).includes('9999') || parseFloat(home.btnPillRadius) > 20, home.btnPillRadius);
  await shot(cdp, '01-home.png', true);

  await goto(cdp, BASE + '/models');
  const models = await ev(cdp, `({ rows: document.querySelectorAll('.model-row:not(.head)').length, title: document.title, drawer: !!document.querySelector('#drawer') })`);
  check('模型目录渲染正常', models.rows >= 1, models);
  await shot(cdp, '02-models.png', true);

  await goto(cdp, BASE + '/insights');
  const ins = await ev(cdp, `({ cards: document.querySelectorAll('.post-card').length, title: document.title })`);
  check('洞察列表渲染正常', ins.cards >= 1, ins);
  await shot(cdp, '03-insights.png');
  await goto(cdp, BASE + '/insights/getting-started');
  const detail = await ev(cdp, `({ h1: (document.querySelector('#a-title')||{}).textContent, bodyHtml: (document.querySelector('#a-body')||{}).innerHTML.length, code: document.querySelectorAll('#a-body pre').length })`);
  check('文章详情 Markdown 渲染正常', detail.h1 && detail.code >= 1, detail);
  await shot(cdp, '04-insight-detail.png');

  await goto(cdp, BASE + '/console');
  await ev(cdp, SETVAL('#login-user', 'admin'));
  await ev(cdp, SETVAL('#login-pwd', 'admin123'));
  await ev(cdp, `document.querySelector('#btn-login').click(); true`);
  await sleep(1600);
  const ov = await ev(cdp, `({ cards: document.querySelectorAll('#page-overview .card').length, charts: document.querySelectorAll('canvas').length, navItems: document.querySelectorAll('nav a').length, ck: !!document.querySelector('#page-channels'), cms: !!document.querySelector('#page-cms') })`);
  check('管理员登录后概览渲染', ov.cards >= 4 && ov.navItems >= 10 && ov.ck && ov.cms, ov);
  await shot(cdp, '05-console-overview.png', true);

  await ev(cdp, `document.querySelector('nav a[data-page="channels"]').click(); true`);
  await sleep(800);
  const ck = await ev(cdp, `({ tabs: document.querySelectorAll('#ck-tabs .ck-tab').length, stats: document.querySelectorAll('#ck-stats .ck-stat').length, cards: document.querySelectorAll('.ck-card').length, prefs: document.querySelectorAll('#ck-prefs .ck-pref').length, tabTitle: document.querySelector('#page-title').textContent })`);
  check('渠道总览（截图1风格）渲染', ck.tabs === 4 && ck.stats >= 5 && ck.prefs === 3 && ck.cards >= 1, ck);
  await shot(cdp, '06-channels-dashboard.png', true);
  await ev(cdp, `document.querySelector('#ck-tabs .ck-tab[data-ctab="usage"]').click(); true`);
  await sleep(300);
  const usage = await ev(cdp, `({ tableRows: document.querySelectorAll('#channel-table tbody tr').length })`);
  check('渠道总览-用量统计页签', usage.tableRows >= 1, usage);
  await ev(cdp, `document.querySelector('#ck-tabs .ck-tab[data-ctab="check"]').click(); true`);
  await sleep(200);
  await ev(cdp, `const b=document.querySelector('#ck-check-now'); if(b) b.click(); true`);
  await sleep(1800);
  const checked = await ev(cdp, `({ rows: document.querySelectorAll('#channel-table tbody tr').length, ok: document.querySelectorAll('#channel-table .badge.ok').length })`);
  check('渠道总览-连通检测页签（批量检测）', checked.rows >= 1 && checked.ok >= 1, checked);
  await shot(cdp, '07-channels-check.png');

  await ev(cdp, `document.querySelector('nav a[data-page="cms"]').click(); true`);
  await sleep(700);
  const cms = await ev(cdp, `({ tabs: document.querySelectorAll('#cms-tabs .ck-tab').length, siteName: document.querySelector('#cms-site-name').value, faqRows: (()=>{document.querySelector('#cms-tabs .ck-tab[data-cmtab="faqs"]').click();return document.querySelectorAll('#cms-faq-list .cms-faq-row').length})(), insRows: (()=>{document.querySelector('#cms-tabs .ck-tab[data-cmtab="insights"]').click();return document.querySelectorAll('#cms-insight-table tbody tr').length})() })`);
  check('CMS 内容管理渲染（设置/FAQ/文章）', cms.tabs >= 5 && cms.faqRows >= 1 && cms.insRows >= 1, cms);
  await ev(cdp, `document.querySelector('#cms-tabs .ck-tab[data-cmtab="settings"]').click(); true`);
  await shot(cdp, '08-cms-settings.png', true);
  await ev(cdp, `document.querySelector('#cms-tabs .ck-tab[data-cmtab="insights"]').click(); true`);
  await sleep(200);
  await shot(cdp, '09-cms-insights.png');

  await ev(cdp, `document.querySelector('#btn-user').click(); true`); await sleep(200);
  const cmdk = await ev(cdp, `(() => { openCmk(); return !document.querySelector('#cmdk').classList.contains('hidden'); })()`);
  check('Cmd+K 命令面板可打开', cmdk);
  await shot(cdp, '10-cmdk.png');
  await ev(cdp, `closeCmk(); true`);

  check('页面无 JS 异常', errs.length === 0, errs.slice(0, 3));
  console.log('\n截图目录:', OUT);
  console.log('RESULT_JSON:' + JSON.stringify({ pass: Object.values(results).filter((x) => x.ok).length, fail: Object.values(results).filter((x) => !x.ok).map((x, i) => x).length, errs: errs.slice(0, 3) }));
  await cdp.send('Browser.close').catch(() => {});
  process.exit(0);
}
main().catch((e) => { console.error('UI CHECK FAIL:', e); process.exit(1); });
