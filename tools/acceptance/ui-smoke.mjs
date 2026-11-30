// L3 UI 冒烟：遍历视图 + 关键控件 + 交互
const port = process.argv[2];
const out = process.argv[3];
const fs = await import('node:fs');

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = list.find(x => (x.url || '').includes('index.html'));
if (!target) { fs.writeFileSync(out, JSON.stringify({ error: 'no renderer target' })); process.exit(2); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const pend = new Map(); const exceptions = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') {
    exceptions.push((m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text || '').slice(0, 300));
  }
  if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); }
};
const send = (method, params = {}) => new Promise((res, rej) => { const mid = ++id; pend.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params })); });
const ev = async (expr, aw = true) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: aw, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result ? r.result.value : null;
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

await send('Runtime.enable');
await send('Page.enable');
await sleep(1500);

const views = ['network', 'clean', 'big', 'nm', 'bsod', 'audit', 'sys', 'share', 'users', 'cred', 'snapshot', 'power', 'quickaccess', 'startup', 'cap', 'crypt', 'settings'];
const results = [];
for (const v of views) {
  let ok = false, detail = '';
  try {
    await ev(`switchView(${JSON.stringify(v)}); 1`);
    await sleep(900);
    const active = await ev(`(() => { const a = document.querySelector('.view.active'); return a ? a.id : ''; })()`);
    ok = active === ('view-' + v);
    detail = active || 'no active view';
  } catch (e) { detail = e.message.slice(0, 120); }
  results.push({ view: v, ok, detail });
}

// 关键控件
const controls = await ev(`(() => ({
  nav: document.querySelectorAll('.nav-item').length,
  qaMirror: !!document.getElementById('qaMirrorInput'),
  qaSave: !!document.getElementById('btnQaMirrorSave'),
  qaFolder: !!document.getElementById('btnQaFolder'),
  qaAuto: !!document.getElementById('chkQaAuto'),
  powerCards: !!document.getElementById('powerCards'),
  capFilter: !!document.getElementById('capFilter'),
  cryptSteps: !!document.getElementById('cryptSteps') || !!document.getElementById('cryptInput'),
  ctxNav: !!document.querySelector('[data-view="ctxmenu"]')
}))()`);

// 交互：保存镜像路径 + 打开目录
let interact = { save: null, open: null };
try {
  await ev(`switchView('quickaccess'); 1`);
  await sleep(2500);
  interact.save = await ev(`(async () => {
    const i = document.getElementById('qaMirrorInput'); i.value = 'D:\\\\Backup\\\\QuickAccess';
    document.getElementById('btnQaMirrorSave').click();
    await new Promise(r => setTimeout(r, 2500));
    const st = await window.api.qaStatus();
    return st && st.mirrorDir;
  })()`);
  const t0 = Date.now();
  interact.open = await ev(`(async () => await window.api.qaOpenDir())()`);
  interact.openMs = Date.now() - t0;
  interact.qaStatusMs = await ev(`(async () => { const t=Date.now(); await window.api.qaStatus(); return Date.now()-t; })()`);
  interact.powerStatusMs = await ev(`(async () => { const t=Date.now(); await window.api.powerStatus(); return Date.now()-t; })()`);
} catch (e) { interact.error = e.message.slice(0, 200); }

// 预取后：切换 → 内容出现 的耗时
let viewSwitch = [];
try {
  await sleep(4500);
  const cases = [
    { view: 'users', sel: '#userRows' },
    { view: 'startup', sel: '#startupRows' },
    { view: 'cred', sel: '#credRows' }
  ];
  for (const c of cases) {
    const t0 = Date.now();
    await ev(`switchView('${c.view}'); 1`);
    let ok = false;
    for (let i = 0; i < 20; i++) {
      const n = await ev(`(document.querySelector('${c.sel}') || {children:[]}).children.length`);
      if (n > 0) { ok = true; break; }
      await sleep(100);
    }
    viewSwitch.push({ view: c.view, ms: Date.now() - t0, ok });
  }
} catch (e) { viewSwitch.push({ error: e.message.slice(0, 120) }); }
interact.viewSwitch = viewSwitch;

fs.writeFileSync(out, JSON.stringify({ ok: exceptions.length === 0, views: results, controls, interact, exceptions }, null, 2));
ws.close();
process.exit(0);
