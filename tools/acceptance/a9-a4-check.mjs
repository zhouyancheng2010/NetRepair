// A9（表格组件）+ A4（任务中心打点）黑盒验收：通过 CDP 驱动真实渲染进程。
//
// 用法：node tools/acceptance/a9-a4-check.mjs <port> <outDir>
// 前置：应用以 --remote-debugging-port=<port> 启动（dev 或安装版均可）。
//
// 只做只读操作：进程/服务列表读取、垃圾扫描（cleanScan，只测量不删除）、
// 大文件扫描（大文件页的“扫描”只读，随后立刻取消）。
import fs from 'node:fs';
import path from 'node:path';

const port = process.argv[2];
const outDir = process.argv[3] || path.join(process.cwd(), 'docs', 'test-reports', 'a9-a4');
fs.mkdirSync(outDir, { recursive: true });

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = list.find((x) => (x.url || '').includes('index.html'));
if (!target) {
  fs.writeFileSync(path.join(outDir, 'a9-a4.json'), JSON.stringify({ error: 'no renderer target' }));
  process.exit(2);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0;
const pend = new Map();
const exceptions = [];
let loadFired = 0;
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Page.loadEventFired') loadFired += 1;
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    exceptions.push(((d.exception && d.exception.description) || d.text || '').slice(0, 400));
  }
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id);
    pend.delete(m.id);
    m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
  }
};
const send = (method, params = {}, timeoutMs = 30000) => new Promise((res, rej) => {
  const mid = ++id;
  const timer = setTimeout(() => {
    pend.delete(mid);
    rej(new Error(`CDP 命令超时 ${timeoutMs}ms：${method}`));
  }, timeoutMs);
  pend.set(mid, {
    res: (v) => { clearTimeout(timer); res(v); },
    rej: (e) => { clearTimeout(timer); rej(e); }
  });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr, timeoutMs = 45000) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, timeoutMs);
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result ? r.result.value : null;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (name) => {
  try {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(outDir, name + '.png'), Buffer.from(r.data, 'base64'));
  } catch (e) { /* 截图失败不影响结论 */ }
};
const waitFor = async (expr, timeoutMs = 15000, stepMs = 150) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await ev(expr);
    if (v) return v;
    await sleep(stepMs);
  }
  return null;
};

const results = [];
const record = (id, name, ok, detail) => {
  results.push({ id, name, ok: !!ok, detail: detail === undefined ? '' : detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + id + '  ' + name + (detail ? '  → ' + JSON.stringify(detail) : ''));
};

await send('Runtime.enable');
await send('Page.enable');
// 回到不带参数的正常页面（上一次回滚用例可能把窗口留在 ?legacy-table=1），再重载拿最新前端代码
const baseUrl = target.url.split('?')[0];
const beforeReload = loadFired;
await send('Page.navigate', { url: baseUrl });
let waited = 0;
while (loadFired <= beforeReload && waited < 20000) { await sleep(100); waited += 100; }
await sleep(500);
await waitFor(`typeof switchView === 'function' && typeof TableWidget === 'object' && document.readyState === 'complete'`, 20000, 200);
// 预热后端：首次调用 C++ 会被杀软/冷读拖慢，先把 procList/svcList 跑一次
try {
  await ev(`(async () => { await window.api.procList(); await window.api.svcList(); return 1; })()`, 120000);
} catch (e) { /* 预热失败不影响后续用例判定 */ }
await sleep(800);

/* ---------------- A9-01 表头三态排序 ---------------- */
try {
  await ev(`switchView('sys'); 1`);
  const ready = await waitFor(`document.querySelectorAll('#procRows .sys-row').length > 0`, 40000);
  if (!ready) throw new Error('进程列表未加载');

  // A9-00：初始默认排序（进程按内存倒序）——白盒复测发现 mount 曾忽略 sortKey/sortDir
  const initial = await ev(`({ state: tableState.proc.getState(), aria: document.querySelector('#procTable .sys-thead [data-sort-key="memKB"]').getAttribute('aria-sort') })`);
  const memOrder = await ev(`Array.from(document.querySelectorAll('#procRows .sys-row')).map(r => r.children[3].textContent.trim())`);
  const memValues = memOrder.map((t) => {
    const m = /([\d.]+)\s*(KB|MB|GB)/.exec(t);
    if (!m) return null;
    const n = Number(m[1]);
    return m[2] === 'KB' ? n : m[2] === 'MB' ? n * 1024 : n * 1024 * 1024;
  });
  const sortedDesc = memValues.every((v, i) => i === 0 || memValues[i - 1] >= v);
  record('A9-00', '进入系统页时进程按内存倒序（默认排序生效）',
    initial && initial.state.sortKey === 'memKB' && initial.state.sortDir === 'desc' && initial.aria === 'descending' && sortedDesc,
    { state: initial && initial.state, aria: initial && initial.aria, first3: memOrder.slice(0, 3), sortedDesc });

  const rawPids = await ev(`sysState.procs.slice(0, 20).map(p => String(p.pid))`);
  const allNames = await ev(`sysState.procs.map(p => p.name || ('PID ' + p.pid))`);
  const domPids = () => ev(`Array.from(document.querySelectorAll('#procRows .sys-row')).map(r => r.children[1].textContent.trim())`);
  const domNames = () => ev(`Array.from(document.querySelectorAll('#procRows .sys-row')).map(r => r.children[0].textContent.trim())`);
  const ariaSort = () => ev(`document.querySelector('#procTable .sys-thead [data-sort-key="name"]').getAttribute('aria-sort')`);
  const clickHead = () => ev(`document.querySelector('#procTable .sys-thead [data-sort-key="name"]').click(); 1`);

  await clickHead();
  const ascSort = await ariaSort();
  const ascNames = await domNames();
  await clickHead();
  const descSort = await ariaSort();
  const descNames = await domNames();
  await clickHead();
  const noneSort = await ariaSort();
  const nonePids = await domPids();
  const noneState = await ev(`tableState.proc.getState()`);

  // 期望：对全量行做稳定排序后取第一页（降序时同名项保持原始相对顺序）
  const ascExpected = allNames.slice().sort((a, b) => a.localeCompare(b, 'zh')).slice(0, ascNames.length);
  const descExpected = allNames.slice().sort((a, b) => b.localeCompare(a, 'zh')).slice(0, descNames.length);
  const checks = {
    ascAria: ascSort === 'ascending',
    descAria: descSort === 'descending',
    noneAria: noneSort === 'none',
    ascOrder: JSON.stringify(ascNames) === JSON.stringify(ascExpected),
    descOrder: JSON.stringify(descNames) === JSON.stringify(descExpected),
    noneOrder: JSON.stringify(nonePids) === JSON.stringify(rawPids),
    noneStateCleared: noneState.sortKey === null && noneState.sortDir === null
  };
  const ok = Object.values(checks).every(Boolean);
  record('A9-01', '名称表头：升序 → 降序 → 恢复原序（含 aria-sort）', ok, { checks, rows: ascNames.length });
  await shot('a9-01-proc-sorted');
} catch (e) {
  record('A9-01', '名称表头三态排序', false, e.message);
}

/* ---------------- A9-02 筛选 300ms 防抖 + 计数同步 ---------------- */
try {
  await ev(`switchView('sys'); switchSysTab('svc'); 1`);
  const ready = await waitFor(`document.querySelectorAll('#svcRows .sys-row').length > 0`, 40000);
  if (!ready) throw new Error('服务列表未加载');
  // A9-00b：服务列表默认按状态升序（运行中在前）
  const svcInitial = await ev(`({ state: tableState.svc.getState(), firstStates: Array.from(document.querySelectorAll('#svcRows .sys-row')).slice(0, 3).map(r => r.children[2].textContent.trim()) })`);
  const svcRunningFirst = svcInitial && svcInitial.firstStates.length > 0 && svcInitial.firstStates[0] === '运行中';
  record('A9-00b', '进入服务列表时按状态升序（运行中在前）',
    svcInitial && svcInitial.state.sortKey === 'state' && svcInitial.state.sortDir === 'asc' && svcRunningFirst,
    svcInitial);
  const totalText = () => ev(`(document.querySelector('#svcTable .tw-total') || {}).textContent || ''`);
  const before = await totalText();

  await ev(`(() => { const i = document.getElementById('sysSearch'); i.value = 'Win'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  // 组件内是 300ms 防抖；后台窗口的定时器可能被节流，这里等“查询已生效”而不是死等固定时长
  await waitFor(`tableState.svc.getState().query === 'Win'`, 8000, 150);
  await sleep(150);
  const after = await totalText();
  const rowsText = await ev(`Array.from(document.querySelectorAll('#svcRows .sys-row')).map(r => (r.textContent || '').toLowerCase())`);
  const allMatch = rowsText.length > 0 && rowsText.every((t) => t.includes('win'));
  const pagerHidden = await ev(`document.querySelector('#svcTable .tw-pager').hidden`);
  const beforeN = Number((/(\d+)/.exec(before) || [])[1] || 0);
  const afterN = Number((/(\d+)/.exec(after) || [])[1] || 0);
  record('A9-02', '筛选框输入 Win：仅剩命中项，计数同步', allMatch && afterN > 0 && afterN < beforeN && !pagerHidden,
    { before, after, rows: rowsText.length });
  await shot('a9-02-svc-filtered');

  // A9-06 键盘可达（在筛选后的服务表上验证：聚焦显示名表头 + Enter 排序）
  const keyboard = await ev(`(() => {
    const h = document.querySelector('#svcTable .sys-thead [data-sort-key="display"]');
    h.focus();
    const active = document.activeElement === h;
    h.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return { active, aria: h.getAttribute('aria-sort') };
  })()`);
  const svcNames = await ev(`Array.from(document.querySelectorAll('#svcRows .sys-row')).map(r => { const n = r.children[0].querySelector('.name'); return n ? n.textContent.trim() : r.children[0].textContent.trim(); })`);
  const sortedSvcNames = svcNames.slice().sort((a, b) => a.localeCompare(b, 'zh'));
  const ascending = JSON.stringify(svcNames) === JSON.stringify(sortedSvcNames);
  record('A9-06', 'Tab 聚焦表头 + Enter 排序，aria-sort 更新', keyboard.active && keyboard.aria === 'ascending' && ascending,
    { keyboard, rows: svcNames.length, order: svcNames.slice(0, 3), ascending });
} catch (e) {
  record('A9-02/A9-06', '筛选与键盘排序', false, e.message);
}

/* ---------------- A9-07 空数据 ---------------- */
try {
  await ev(`(() => { const i = document.getElementById('sysSearch'); i.value = 'zzz-no-such-service'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  await waitFor(`tableState.svc.getState().query === 'zzz-no-such-service'`, 8000, 150);
  await sleep(150);
  const empty = await ev(`(document.querySelector('#svcRows .tw-empty') || {}).textContent || ''`);
  const pagerHidden = await ev(`document.querySelector('#svcTable .tw-pager').hidden`);
  const rows = await ev(`document.querySelectorAll('#svcRows .sys-row').length`);
  record('A9-07', '数据为空显示「暂无数据」，分页隐藏', empty === '暂无数据' && pagerHidden === true && rows === 0, { empty, pagerHidden, rows });
} catch (e) {
  record('A9-07', '空态', false, e.message);
}

/* ---------------- A9-03 视图切换后状态记忆 ---------------- */
try {
  await ev(`(() => { const i = document.getElementById('sysSearch'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  await waitFor(`tableState.svc.getState().query === ''`, 8000, 150);
  await sleep(150);
  const nextBtn = `Array.from(document.querySelectorAll('#svcTable .tw-pager .tw-btn')).find(b => b.textContent === '下一页')`;
  await ev(`${nextBtn}.click(); 1`);
  const pageBefore = await ev(`document.querySelector('#svcTable .tw-page').textContent`);
  await ev(`switchView('clean'); 1`);
  await sleep(600);
  await ev(`switchView('sys'); 1`);
  await sleep(600);
  const pageAfter = await ev(`document.querySelector('#svcTable .tw-page').textContent`);
  record('A9-03', '切到第 2 页 → 切走再回来，页码保留（已记忆）', pageBefore === pageAfter && /^第 2\//.test(pageAfter), { pageBefore, pageAfter });
  await shot('a9-03-page-memory');

  // A9-03b：切 进程/服务 Tab 时只应清搜索词，页码同样保留（白盒复测发现的问题）
  await ev(`switchSysTab('proc'); 1`);
  await waitFor(`document.querySelectorAll('#procRows .sys-row').length > 0`, 10000);
  await ev(`(() => { const p = document.querySelectorAll('#procTable .tw-pager .tw-btn'); const next = Array.from(p).find(b => b.textContent === '下一页'); if (next && !next.disabled) next.click(); return 1; })()`);
  const procPageBefore = await ev(`document.querySelector('#procTable .tw-page').textContent`);
  await ev(`switchSysTab('svc'); 1`);
  await sleep(400);
  await ev(`switchSysTab('proc'); 1`);
  await sleep(400);
  const procPageAfter = await ev(`document.querySelector('#procTable .tw-page').textContent`);
  record('A9-03b', '切换「进程 / 服务」Tab 后页码保留（只清搜索词）',
    procPageBefore === procPageAfter && /^第 2\//.test(procPageAfter), { procPageBefore, procPageAfter });
} catch (e) {
  record('A9-03', '状态记忆', false, e.message);
}

/* ---------------- A9-04 排序后点“结束”命中当前行 ---------------- */
try {
  await ev(`switchView('sys'); switchSysTab('proc'); 1`);
  await sleep(800);
  const info = await ev(`(() => { window.__confirmMsg = ''; window.confirm = (m) => { window.__confirmMsg = String(m); return false; }; return 1; })()`);
  void info;
  // 先按 PID 升序，让行索引与原始顺序不同
  await ev(`(() => { const h = document.querySelector('#procTable .sys-thead [data-sort-key="pid"]'); h.click(); return 1; })()`);
  const target = await ev(`(() => {
    const rows = Array.from(document.querySelectorAll('#procRows .sys-row'));
    const row = rows.find(r => { const b = r.querySelector('button'); return b && !b.disabled; });
    if (!row) return null;
    const pid = row.children[1].textContent.trim();
    const name = row.children[0].textContent.trim();
    row.querySelector('button').click();
    return { pid, name };
  })()`);
  const msg = await ev(`window.__confirmMsg`);
  const ok = !!(target && msg && msg.includes('PID ' + target.pid));
  record('A9-04', '排序后点「结束」命中的是当前行 PID', ok, { row: target, confirm: msg });
  await ev(`(() => { delete window.confirm; return 1; })()`);
} catch (e) {
  record('A9-04', '行内操作绑定', false, e.message);
}

/* ---------------- A9-05 大文件勾选（Set<path>）跨排序/翻页保持 ---------------- */
try {
  await ev(`switchView('big'); 1`);
  await sleep(400);
  const items = [
    { path: 'C:\\fake\\alpha.bin', bytes: 314572800, date: '2024-01-05' },
    { path: 'C:\\fake\\bravo.bin', bytes: 104857600, date: '2024-02-11' },
    { path: 'C:\\fake\\charlie.bin', bytes: 209715200, date: '2023-12-01' },
    { path: 'C:\\fake\\delta.bin', bytes: 52428800, date: '2024-03-09' },
    { path: 'C:\\fake\\echo.bin', bytes: 734003200, date: '2024-04-20' }
  ];
  await ev(`renderBigRows(${JSON.stringify(items)}, false, 42); 1`);
  await sleep(300);
  const picked = await ev(`(() => {
    const rows = Array.from(document.querySelectorAll('#bigList .big-row'));
    const wanted = ['C:\\\\fake\\\\alpha.bin', 'C:\\\\fake\\\\bravo.bin', 'C:\\\\fake\\\\echo.bin'];
    wanted.forEach((p) => {
      const row = rows.find(r => (r.children[1] && r.children[1].textContent === p) || (r.textContent || '').includes(p));
      if (row) row.querySelector('input[type=checkbox]').click();
    });
    return Array.from(bigPicked).sort();
  })()`);
  // 排序（点“大小”表头）+ 换页尺寸，勾选不能丢
  await ev(`(() => { const h = document.querySelector('#bigTable .big-thead [data-sort-key="bytes"]'); h.click(); return 1; })()`);
  await sleep(200);
  await ev(`(() => { const s = document.querySelector('#bigTable .tw-size-sel'); s.value = '10'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
  await sleep(200);
  const afterPicked = await ev(`Array.from(bigPicked).sort()`);
  const pickedRows = await ev(`document.querySelectorAll('#bigList .big-row.picked').length`);
  const footer = await ev(`document.getElementById('bigSelected').textContent`);
  const expect = ['C:\\fake\\alpha.bin', 'C:\\fake\\bravo.bin', 'C:\\fake\\echo.bin'].sort();
  const ok = JSON.stringify(picked) === JSON.stringify(expect)
    && JSON.stringify(afterPicked) === JSON.stringify(expect)
    && pickedRows === 3
    && /已选 3 项/.test(footer);
  record('A9-05', '勾选 3 项 → 排序/翻页后仍是这 3 个路径', ok, { picked, afterPicked, pickedRows, footer });
  await shot('a9-05-big-picked');

  /* A9-05b：筛选态下“取消全选”必须清空全部（含被筛选隐藏的项）——黑盒复测发现的问题 */
  await ev(`(() => { const t = document.getElementById('bigThreshold'); return 1; })()`);
  await ev(`renderBigRows(${JSON.stringify(items)}, false, 42); 1`);
  await sleep(200);
  await ev(`document.getElementById('bigChkAll').click(); 1`);
  await sleep(200);
  const allFive = await ev(`({ picked: Array.from(bigPicked).sort(), footer: document.getElementById('bigSelected').textContent, chk: document.getElementById('bigChkAll').checked })`);
  await ev(`(() => { const i = document.querySelector('#bigTable .tw-filter'); i.value = 'alpha'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  await waitFor(`tableState.big.getState().query === 'alpha'`, 8000, 150);
  await sleep(200);
  const visibleAfterFilter = await ev(`document.querySelectorAll('#bigList .big-row').length`);
  // 点“全选”取消（此时只有 1 行可见）
  await ev(`document.getElementById('bigChkAll').click(); 1`);
  await sleep(200);
  const afterUncheck = await ev(`({ picked: Array.from(bigPicked).sort(), footer: document.getElementById('bigSelected').textContent, chk: document.getElementById('bigChkAll').checked, ind: document.getElementById('bigChkAll').indeterminate })`);
  await ev(`(() => { const i = document.querySelector('#bigTable .tw-filter'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  await waitFor(`tableState.big.getState().query === ''`, 8000, 150);
  const cleared = afterUncheck && afterUncheck.picked.length === 0 && /已选 0 项/.test(afterUncheck.footer || '') && afterUncheck.chk === false && afterUncheck.ind === false;
  record('A9-05b', '筛选态下取消全选 → 清空全部选择（不残留隐藏项）', allFive && allFive.picked.length === 5 && visibleAfterFilter === 1 && cleared,
    { allFive, visibleAfterFilter, afterUncheck });

  // 收尾：别把演示数据留在界面上
  await ev(`renderBigRows([], false, 0); 1`);
} catch (e) {
  record('A9-05', '大文件勾选保持', false, e.message);
}

/* ---------------- A4-01 网络检测任务 ---------------- */
try {
  await ev(`switchView('network'); 1`);
  await sleep(600);
  await ev(`document.getElementById('btnRescan').click(); 1`);
  await ev(`openTaskPanel(); 1`);
  await sleep(700);
  const snap = await ev(`(() => {
    const trs = Array.from(document.querySelectorAll('body > div:last-child table tbody tr'));
    return trs.map(tr => ({ label: tr.children[0].textContent, state: tr.children[1].textContent, progress: tr.children[2].textContent }));
  })()`);
  const netRow = (snap || []).find((r) => r.label === '网络检测');
  const done = await waitFor(`(() => {
    const trs = Array.from(document.querySelectorAll('body > div:last-child table tbody tr'));
    const row = trs.find(tr => tr.children[0].textContent === '网络检测');
    return row && row.children[1].textContent === '已完成' ? row.children[2].textContent : '';
  })()`, 30000);
  record('A4-01', '网络检测出现在任务面板并最终「已完成」', !!netRow && !!done, { during: netRow, afterProgress: done });
  await shot('a4-01-task-panel');
} catch (e) {
  record('A4-01', '网络检测任务', false, e.message);
}

/* ---------------- A4-02 清理扫描进度百分比 ---------------- */
try {
  const progress = await ev(`(async () => {
    const p = window.api.cleanScan();
    const seen = [];
    const t0 = Date.now();
    // 首次测量要遍历 Temp/组件存储，磁盘忙时可能 1-2 分钟
    while (Date.now() - t0 < 150000) {
      const r = await window.api.tasksList();
      const t = (r.vm.rows || []).find(x => x.type === 'clean-scan');
      if (t) {
        seen.push({ state: t.state, progress: t.progress });
        if (t.state !== 'running') break;
      }
      await new Promise(r2 => setTimeout(r2, 300));
    }
    await p;
    return seen;
  })()`, 240000);
  const values = (progress || []).map((x) => x.progress);
  const changed = values.some((v, i) => i > 0 && v !== values[i - 1]);
  const last = progress && progress.length ? progress[progress.length - 1] : null;
  const ok = changed && !!last && last.state === 'done' && last.progress === 100;
  record('A4-02', '垃圾扫描进度百分比变化并收敛到 100', ok, { samples: values.slice(-8), last });
  await shot('a4-02-task-progress');
} catch (e) {
  record('A4-02', '清理进度', false, e.message);
}

/* ---------------- A4-03 取消运行中任务 ---------------- */
try {
  const out = await ev(`(async () => {
    const run = window.api.bigFiles({ minMB: 300, drive: 'C:' });
    let id = '';
    for (let i = 0; i < 40 && !id; i++) {
      await new Promise(r => setTimeout(r, 250));
      const r = await window.api.tasksList();
      const t = (r.vm.rows || []).find(x => x.type === 'bigfiles' && x.state === 'running');
      if (t) id = t.id;
    }
    if (!id) return { error: '没找到运行中的大文件扫描任务' };
    const cancel = await window.api.taskCancel(id);
    const res = await run;
    await new Promise(r => setTimeout(r, 400));
    const after = await window.api.tasksList();
    const row = (after.vm.rows || []).find(x => x.id === id);
    return { id, cancel, resError: res && res.error, state: row && row.state, stateText: row && row.stateText };
  })()`);
  record('A4-03', '取消运行中任务：状态「已取消」且子进程结束', !!(out && out.cancel && out.cancel.ok && out.state === 'cancelled' && out.resError === 'TASK_CANCELLED'), out);
} catch (e) {
  record('A4-03', '取消任务', false, e.message);
}

/* ---------------- A4-04 连续 3 个任务：倒序、无重复 ---------------- */
try {
  const out = await ev(`(async () => {
    await window.api.scan();
    await window.api.scan();
    await window.api.scan();
    const r = await window.api.tasksList();
    const rows = r.vm.rows || [];
    const ids = rows.map(x => x.id);
    // 任务 id 形如 task-<毫秒时间戳>-<序号>：用其中的创建时间判断倒序
    const stamps = ids.map((id) => Number(String(id).split('-')[1]) || 0);
    const sortedDesc = stamps.every((v, i) => i === 0 || stamps[i - 1] >= v);
    return { count: rows.length, unique: new Set(ids).size === ids.length, sortedDesc, labels: rows.slice(0, 4).map(x => x.label) };
  })()`, 180000);
  record('A4-04', '连续任务按开始时间倒序、无重复', !!(out && out.unique && out.sortedDesc && out.count >= 3), out);
  await ev(`refreshTaskPanel(); 1`);
  await sleep(400);
  await shot('a4-04-task-list');
} catch (e) {
  record('A4-04', '任务列表顺序', false, e.message);
}

/* ---------------- A4-05 失败任务（UI 渲染由单测覆盖） ----------------
 * 失败态需要真实的后端错误（如权限不足），自动化里不便稳定复现；
 * 由 test/task-center.test.js + test/tasks-prune.test.js 覆盖状态/文案链路。
 */

/* ---------------- A4-06 并发任务：取消其一不影响另一个 ---------------- */
try {
  const out = await ev(`(async () => {
    // 用大文件扫描（整盘 >300MB，实测 1~2 分钟）而不是垃圾扫描：后者 2~3 秒就跑完，
    // 等测试读到"两个 running"再去取消时早已结束，属于测试自身不稳。
    const p1 = window.api.bigFiles({ minMB: 300, drive: 'C:' });
    const p2 = window.api.bigFiles({ minMB: 300, drive: 'C:' });
    let ids = [];
    for (let i = 0; i < 120 && ids.length < 2; i += 1) {
      await new Promise(r => setTimeout(r, 250));
      const r = await window.api.tasksList();
      ids = (r.vm.rows || []).filter(x => x.type === 'bigfiles' && x.state === 'running').map(x => x.id);
    }
    if (ids.length < 2) return { error: '没等到两个并发任务', ids };
    const a = ids[0];
    const b = ids[ids.length - 1];
    const cancelA = await window.api.taskCancel(a);
    await new Promise(r => setTimeout(r, 500));
    const mid = await window.api.tasksList();
    const rowA = (mid.vm.rows || []).find(x => x.id === a);
    const rowB = (mid.vm.rows || []).find(x => x.id === b);
    const cancelB = await window.api.taskCancel(b);
    await Promise.allSettled([p1, p2]);
    return { a, b, cancelA, aState: rowA && rowA.state, bStateDuring: rowB && rowB.state, cancelB };
  })()`, 240000);
  // 判定要点：A 必须被取消；B 不能受 A 影响。B 可能在这 500ms 内自然跑完（扫描很快时），
  // 那就要求它"不是 cancelled"，而不是硬性要求仍在 running（旧写法在快机器上会误报）。
  const bOk = out && (out.bStateDuring === 'running' ? (out.cancelB && out.cancelB.ok) : out.bStateDuring === 'done');
  const ok = !!(out && out.cancelA && out.cancelA.ok && out.aState === 'cancelled' && out.bStateDuring !== 'cancelled' && bOk);
  record('A4-06', '并发两个任务：取消其一，另一个不受影响', ok, out);
} catch (e) {
  record('A4-06', '并发取消隔离', false, e.message);
}

/* ---------------- 收尾：关闭面板，记录异常 ---------------- */
try { await ev(`closeTaskPanel(); 1`); } catch (e) {}
await ev(`switchView('sys'); 1`);
await sleep(500);
await shot('a9-sys-proc');
await ev(`switchSysTab('svc'); 1`);
await sleep(500);
await shot('a9-sys-svc');

/* ---------------- A9-P1 页面切换耗时（预热后）≤1s ---------------- */
try {
  const times = await ev(`(async () => {
    // 注意：页面 CSP 禁用了 eval，ready 判断必须用函数而不是字符串
    const ready = {
      sys: () => document.querySelectorAll('#procRows .sys-row').length > 0,
      clean: () => { const el = document.querySelector('#cleanList'); return !!el && el.children.length > 0; },
      big: () => !!document.getElementById('bigTable')
    };
    const measure = async (view) => {
      const t0 = performance.now();
      switchView(view);
      for (let i = 0; i < 50; i += 1) {
        if (ready[view]()) break;
        await new Promise(r => setTimeout(r, 20));
      }
      return Math.round(performance.now() - t0);
    };
    // 预热一次，避免首次挂载的编译/布局成本
    switchView('sys'); await new Promise(r => setTimeout(r, 300));
    switchView('clean'); await new Promise(r => setTimeout(r, 300));
    switchView('big'); await new Promise(r => setTimeout(r, 300));
    const out = {};
    out.sys = await measure('sys');
    out.clean = await measure('clean');
    out.big = await measure('big');
    switchView('sys');
    return out;
  })()`);
  const ok = times && ['sys', 'clean', 'big'].every((k) => typeof times[k] === 'number' && times[k] <= 1000);
  record('A9-P1', '页面切换 ≤1s（系统 / 清理 / 大文件）', ok, times);
} catch (e) {
  record('A9-P1', '页面切换耗时', false, e.message);
}

/* ---------------- A9-RB 回滚开关 ?legacy-table=1 ---------------- */
try {
  const base = target.url.split('?')[0];
  const before = loadFired;
  await send('Page.navigate', { url: base + '?legacy-table=1' });
  let waited = 0;
  while (loadFired <= before && waited < 20000) { await sleep(100); waited += 100; }
  await sleep(1200);
  const rollback = await ev(`(async () => {
    switchView('sys');
    for (let i = 0; i < 80; i += 1) {
      if (document.querySelectorAll('#procRows .sys-row').length > 0) break;
      await new Promise(r => setTimeout(r, 250));
    }
    return {
      legacyFlag: legacyTableEnabled(),
      widgetMounted: !!(tableState && tableState.proc),
      rows: document.querySelectorAll('#procRows .sys-row').length,
      pager: document.querySelectorAll('#procTable .tw-pager').length,
      oldResizeGrips: document.querySelectorAll('#procTable .sys-thead .col-resizer').length
    };
  })()`, 60000);
  const ok = rollback && rollback.legacyFlag === true && rollback.widgetMounted === false && rollback.rows > 0
    && rollback.pager === 0 && rollback.oldResizeGrips > 0;
  record('A9-RB', '?legacy-table=1 完全退回旧渲染（组件不挂载）', ok, rollback);
  await shot('a9-rb-legacy');
  // 回到正常页面，避免把调试参数留在窗口里
  const before2 = loadFired;
  await send('Page.navigate', { url: base });
  waited = 0;
  while (loadFired <= before2 && waited < 20000) { await sleep(100); waited += 100; }
  await sleep(1200);
} catch (e) {
  record('A9-RB', '回滚开关', false, e.message);
}

const summary = {
  ok: results.every((r) => r.ok) && exceptions.length === 0,
  passed: results.filter((r) => r.ok).length,
  total: results.length,
  results,
  exceptions
};
fs.writeFileSync(path.join(outDir, 'a9-a4.json'), JSON.stringify(summary, null, 2));
console.log('----');
console.log(`通过 ${summary.passed}/${summary.total}；页面异常 ${exceptions.length} 条；报告 ${path.join(outDir, 'a9-a4.json')}`);
ws.close();
process.exit(summary.ok ? 0 : 1);
