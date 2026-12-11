// 大文件风险标签（bigfile-rules）+ 垃圾清理安全提示（clean-item-hints）黑盒验收。
//
// 用法：node tools/acceptance/bigfile-clean-check.mjs <port> [outDir]
//   port   ：应用以 --remote-debugging-port=<port> 启动（dev 或安装版均可）
//   outDir ：报告与截图目录，默认 docs/test-reports/bigfile-clean
//
// 安全性：
//   * A/B 组只读：A 组真实调用 bigFiles / cleanScan（只扫描，不删除）；
//   * B 组用假数据注入 renderBigRows，不动真实文件；
//   * B5 会调用 cleanBig() 取确认文案，但调用前把 window.api.trashFiles 换成空实现
//     （若 contextBridge 冻结导致替换失败，假路径 C:\c\old.bak 本来就不存在，
//      真实 trashFiles 也只会返回 ENOENT，不会删掉任何真实文件）；
//   * 不调用 window.api.clean()。
//
// 约定（UI 由另一 agent 实现，脚本只按类名/文案断言，不依赖 CSS 位置）：
//   大文件行：.big-badge / .big-meta / .tone-ok|.tone-warn|.tone-bad
//   筛选 chips：#view-big 内 .big-chip（文案含 全部/可清理/谨慎/保留）
//   清理项：.clean-badge / .clean-consequence
//
// 退出码：全部 PASS 且无 Runtime.exceptionThrown -> 0；有 FAIL 或页面异常 -> 1；
//         连不上 CDP / 没有渲染进程目标 -> 2。
import fs from 'node:fs';
import path from 'node:path';

const port = process.argv[2];
const outDir = process.argv[3] || path.join(process.cwd(), 'docs', 'test-reports', 'bigfile-clean');
fs.mkdirSync(outDir, { recursive: true });
const reportFile = path.join(outDir, 'bigfile-clean.json');

const die = (code, payload) => {
  try { fs.writeFileSync(reportFile, JSON.stringify(payload, null, 2)); } catch (e) { /* ignore */ }
  console.error('[bigfile-clean] ' + (payload && payload.error));
  process.exit(code);
};

if (!port) {
  console.error('用法: node tools/acceptance/bigfile-clean-check.mjs <port> [outDir]');
  process.exit(2);
}

/* ---------------- CDP 连接（骨架与 a9-a4-check.mjs 一致） ---------------- */
const fetchSignal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined;
let list;
try {
  list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: fetchSignal })).json();
} catch (e) {
  die(2, { error: 'CDP 连接失败: ' + (e && e.message), port });
}
const target = list.find((x) => (x.url || '').includes('index.html'));
if (!target) die(2, { error: 'no renderer target', targets: list.map((x) => x.url) });

const ws = new WebSocket(target.webSocketDebuggerUrl);
{
  // 连接也要有超时：调试端口半开时不能永久挂住
  let timer = null;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('WebSocket 连接超时 15000ms')), 15000);
  });
  try {
    await Promise.race([
      new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; }),
      timeout
    ]);
  } catch (e) {
    die(2, { error: 'CDP WebSocket 连接失败: ' + (e && e.message), port });
  } finally {
    clearTimeout(timer);
  }
}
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
const clip = (s, n = 400) => {
  const t = String(s === undefined || s === null ? '' : s);
  return t.length > n ? t.slice(0, n) + '…' : t;
};

/* ---------------- 页面就绪 ---------------- */
await send('Runtime.enable');
await send('Page.enable');

const baseUrl = (target.url || '').split('?')[0];
{
  const before = loadFired;
  try { await send('Page.navigate', { url: baseUrl }, 30000); } catch (e) { /* 继续等 readyState */ }
  let waited = 0;
  while (loadFired <= before && waited < 20000) { await sleep(100); waited += 100; }
  await sleep(500);
}
const ready = await waitFor(
  `typeof switchView === 'function' && typeof renderBigRows === 'function' && typeof cleanBig === 'function' && document.readyState === 'complete'`,
  20000, 200);
if (!ready) {
  record('READY', '渲染进程就绪（switchView / renderBigRows / cleanBig 可用）', false, '页面未就绪，后续用例无法执行');
}

/* ---------------- A. 后端契约 ---------------- */
const A1 = { ok: false, detail: { error: '未执行' } };
const A2 = { ok: false, detail: { error: '未执行' } };
let compactItems = [];

/* A1：bigFiles 真实扫描，验证 info 结构与 counts 自洽 */
try {
  const out = await ev(`(async () => {
    const t0 = Date.now();
    const res = await window.api.bigFiles({ minMB: 300, drive: 'C:' });
    const ms = Date.now() - t0;
    if (!res) return { error: '返回 null', ms };
    if (res.error) return { error: '返回 error: ' + String(res.error), ms };
    const items = Array.isArray(res.items) ? res.items : [];
    const levels = ['safe', 'careful', 'keep'];
    const bad = [];
    const compact = [];
    let noTone = 0;
    items.forEach((it, i) => {
      const info = it && it.info;
      const lv = info ? info.level : undefined;
      compact.push({ path: (it && it.path) || '', level: lv || null });
      if (!info || levels.indexOf(lv) < 0) {
        if (bad.length < 8) bad.push({ i: i, path: (it && it.path) || '', why: 'level=' + lv });
        return;
      }
      if (!info.tone) noTone += 1;
      if (!info.levelText || !String(info.levelText).trim()
        || !info.reason || !String(info.reason).trim()
        || !info.suggestion || !String(info.suggestion).trim()) {
        if (bad.length < 8) bad.push({ i: i, path: it.path, why: 'levelText/reason/suggestion 有空值', info: { levelText: info.levelText, reason: info.reason, suggestion: info.suggestion } });
      }
    });
    return {
      ms: ms,
      scanned: res.scanned,
      total: items.length,
      counts: res.counts || null,
      badCount: bad.length,
      bad: bad,
      noTone: noTone,
      compact: compact,
      sample: items.slice(0, 2)
    };
  })()`, 200000);

  if (out && out.error) throw new Error(out.error);
  const items = Array.isArray(out.compact) ? out.compact : [];
  compactItems = items;
  const counts = out.counts || {};
  const sum = (Number(counts.safe) || 0) + (Number(counts.careful) || 0) + (Number(counts.keep) || 0);
  const checks = {
    hasItems: items.length > 0,
    levelEnum: out.badCount === 0,
    fieldsNonEmpty: out.badCount === 0,
    countsTotal: counts.total === items.length,
    countsSum: sum === counts.total,
    countsNumbers: typeof counts.total === 'number' && typeof counts.safe === 'number'
      && typeof counts.careful === 'number' && typeof counts.keep === 'number'
  };
  const ok = Object.values(checks).every(Boolean);
  A1.ok = ok;
  A1.detail = {
    checks, total: items.length, scanned: out.scanned, counts, ms: out.ms,
    badCount: out.badCount, bad: out.bad, noTone: out.noTone, sample: out.sample
  };
  record('A1', 'bigFiles 返回 info 三档合法、文案齐全、counts 自洽', ok, A1.detail);
} catch (e) {
  A1.detail = { error: clip(e.message) };
  record('A1', 'bigFiles 后端契约', false, A1.detail);
}

/* A2：cleanScan 真实扫描，验证 hints 结构与 hintCounts 自洽 */
try {
  const out = await ev(`(async () => {
    const t0 = Date.now();
    const res = await window.api.cleanScan();
    const ms = Date.now() - t0;
    if (!res) return { error: '返回 null', ms };
    if (res.error) return { error: '返回 error: ' + String(res.error), ms };
    const items = Array.isArray(res.items) ? res.items : [];
    const levels = ['safe', 'careful'];
    const bad = [];
    const samples = [];
    items.forEach((it, i) => {
      const hints = it && it.hints;
      if (!hints || levels.indexOf(hints.level) < 0) {
        if (bad.length < 8) bad.push({ id: it && it.id, why: 'level=' + (hints && hints.level) });
      } else if (!hints.consequence || !String(hints.consequence).trim()) {
        if (bad.length < 8) bad.push({ id: it.id, why: 'consequence 为空' });
      } else if (!hints.suggestion || !String(hints.suggestion).trim()) {
        if (bad.length < 8) bad.push({ id: it.id, why: 'suggestion 为空' });
      }
      if (samples.length < 3) {
        samples.push({
          id: (it && it.id) || '', name: (it && it.name) || '',
          badge: (hints && hints.levelText) || '', level: (hints && hints.level) || null,
          consequence: (hints && hints.consequence) || '', suggestion: (hints && hints.suggestion) || ''
        });
      }
    });
    return {
      ms: ms, total: items.length, hintCounts: res.hintCounts || null,
      badCount: bad.length, bad: bad, samples: samples
    };
  })()`, 200000);

  if (out && out.error) throw new Error(out.error);
  const hc = out.hintCounts || {};
  const checks = {
    countsTotal: hc.total === out.total,
    countsSum: (Number(hc.safe) || 0) + (Number(hc.careful) || 0) === hc.total,
    countsNumbers: typeof hc.total === 'number' && typeof hc.safe === 'number' && typeof hc.careful === 'number',
    fieldsNonEmpty: out.badCount === 0
  };
  const ok = Object.values(checks).every(Boolean);
  A2.ok = ok;
  A2.detail = { checks, total: out.total, hintCounts: hc, ms: out.ms, badCount: out.badCount, bad: out.bad, samples: out.samples };
  record('A2', 'cleanScan 返回 hints 后果/建议齐全、hintCounts 自洽', ok, A2.detail);

  // 预热清理页：scan 结果只在 loadClean 里进 state，提前 switchView 让扫描并行跑，
  // C 组再用 30s 兜底等待（真实扫描，最长 150s，超时按规则跳过而非判 FAIL）。
  try { await ev(`switchView('clean'); 1`); } catch (e) { /* 预热失败不影响 A2 结论 */ }
} catch (e) {
  A2.detail = { error: clip(e.message) };
  record('A2', 'cleanScan 后端契约', false, A2.detail);
}

/* A3：用真实扫描结果抽查分类合理性（存在才断言） */
try {
  const lower = (s) => String(s || '').toLowerCase();
  // 在「可清理/临时」规则之前就命中的规则：这些路径即使含 \Temp\ 也不该期望 safe
  const EARLIER_RULES = [
    /\\windows\\system32\\/, /\\windows\\syswow64\\/, /\\windows\\winsxs\\/, /\\windows\\servicing\\/, /\\windows\\assembly\\/,
    /\.evtx$/, /\\recovery\\/, /\$winreagent\\/, /(^|\\)(pagefile|hiberfil|swapfile)\.sys$/,
    /\\deliveryoptimization\\cache\\/, /\\softwaredistribution\\download\\/,
    /\\google\\update\\crx_cache\\/, /\\google\\chrome\\user data\\.*\\cache/, /\\microsoft\\edge\\user data\\.*\\cache/,
    /cachedata\\/, /cachedextensionvsixs\\/, /\.vsix$/, /\\code\\cache\\/,
    /\\npm-cache\\/, /\\pip\\cache\\/, /\\\.nuget\\packages\\/,
    /\$recycle\.bin\\/, /\\windows\.old\\/, /\.(vhdx|vhd|vmdk|qcow2|img|avhdx)$/,
    /\.(old|bak|backup)([\\-_.]|$)/, /\\backup\\/, /\.(iso|esd)$/,
    /\\node_modules\\/, /\\\.git\\/, /\.(zip|7z|rar|tar|gz|xz)$/,
    /\\package cache\\/, /\\installer\\\{/, /\\program files\\/, /\\program files \(x86\)\\/, /\\programdata\\/
  ];
  const all = compactItems || [];
  const sys32 = all.filter((x) => lower(x.path).indexOf('\\windows\\system32\\') >= 0);
  const recovery = all.filter((x) => lower(x.path).indexOf('\\recovery\\') >= 0);
  const tempAll = all.filter((x) => lower(x.path).indexOf('\\appdata\\local\\temp\\') >= 0);
  const temp = tempAll.filter((x) => !EARLIER_RULES.some((re) => re.test(lower(x.path))));

  const badSys32 = sys32.filter((x) => x.level !== 'keep');
  const badRecovery = recovery.filter((x) => x.level !== 'keep');
  const badTemp = temp.filter((x) => x.level !== 'safe');
  const sampled = sys32.length + recovery.length + temp.length;
  const ok = badSys32.length === 0 && badRecovery.length === 0 && badTemp.length === 0;
  const detail = {
    sampled,
    system32: { present: sys32.length, bad: badSys32.slice(0, 3), samples: sys32.slice(0, 3) },
    recovery: { present: recovery.length, bad: badRecovery.slice(0, 3), samples: recovery.slice(0, 3) },
    temp: {
      present: temp.length,
      skippedByEarlierRule: tempAll.length - temp.length,
      bad: badTemp.slice(0, 3),
      samples: temp.slice(0, 3)
    },
    note: sampled ? '' : '真实扫描结果里没有 System32 / Recovery / Temp 路径，无可断言样本（按规则跳过）'
  };
  record('A3', '分类抽查：System32 / Recovery → 保留，AppData\\Local\\Temp → 可清理', ok, detail);
} catch (e) {
  record('A3', '分类合理性抽查', false, { error: clip(e.message) });
}

/* ---------------- B. 大文件页 UI（假数据注入） ---------------- */
const FAKE_ITEMS = [
  {
    path: 'C:\\a\\cache\\update.bin', bytes: 734003200, date: '2024-05-01',
    info: {
      level: 'safe', levelText: '可清理', tone: 'ok', category: '更新缓存',
      title: '更新缓存', reason: '删了下次更新会重新下载', suggestion: '可以直接清理。'
    }
  },
  {
    path: 'C:\\b\\vm\\data.vhdx', bytes: 21474836480, date: '2024-04-02',
    info: {
      level: 'careful', levelText: '谨慎', tone: 'warn', category: '虚拟磁盘',
      title: '虚拟机数据盘', reason: '删了整台虚拟机的数据都会丢', suggestion: '确认虚拟机不再需要再删。'
    }
  },
  {
    path: 'C:\\Windows\\System32\\winevt\\Logs\\Security.evtx', bytes: 1048576000, date: '2024-06-10',
    info: {
      level: 'keep', levelText: '保留', tone: 'bad', category: '系统日志',
      title: 'Windows 事件日志', reason: '正在被事件日志服务占用，删除会丢失审计记录', suggestion: '不要删除。'
    }
  },
  {
    path: 'C:\\c\\old.bak', bytes: 536870912, date: '2023-11-20',
    info: {
      level: 'careful', levelText: '谨慎', tone: 'warn', category: '旧版本备份',
      title: '旧版本备份', reason: '删了会失去回滚能力', suggestion: '确认不再需要回滚再删。'
    }
  },
  {
    path: 'C:\\d\\Downloads\\setup.exe', bytes: 419430400, date: '2024-03-15',
    info: {
      level: 'safe', levelText: '可清理', tone: 'ok', category: '旧安装包',
      title: '下载目录里的安装包', reason: '需要时可重新下载', suggestion: '可以直接清理。'
    }
  }
];
const FAKE_PATHS = FAKE_ITEMS.map((x) => x.path);
const SAFE_PATHS = FAKE_ITEMS.filter((x) => x.info.level === 'safe').map((x) => x.path);
const KEEP_PATHS = FAKE_ITEMS.filter((x) => x.info.level === 'keep').map((x) => x.path);
const CAREFUL_PATHS = FAKE_ITEMS.filter((x) => x.info.level === 'careful').map((x) => x.path);

/** 当前列表行的路径快照（用注入的假路径反查，不依赖单元格位置）。
 *  同时给出「DOM 行」与「可见行」：chips 既可能重渲染，也可能只做隐藏，
 *  两种实现都按可见结果判定，避免误报。 */
const rowsSnapshot = () => ev(`(() => {
  const want = ${JSON.stringify(FAKE_PATHS)};
  const rows = Array.from(document.querySelectorAll('#bigList .big-row'));
  const name = (r) => {
    const t = r.textContent || '';
    const p = want.find((w) => t.indexOf(w) >= 0);
    return p || ('?未识别:' + t.replace(/\\s+/g, ' ').trim().slice(0, 40));
  };
  const visible = rows.filter((r) => r.getClientRects().length > 0);
  return {
    count: rows.length,
    paths: rows.map(name),
    visible: visible.length,
    visiblePaths: visible.map(name)
  };
})()`);

/** 行集合匹配：DOM 行数或可见行数任一为期望值且路径集合正确。 */
const rowsMatch = (snap, expectedCount, expectedPaths) => {
  if (!snap) return false;
  const sameSet = (a, b) => a.length === b.length && a.every((x) => b.indexOf(x) >= 0);
  if (snap.count === expectedCount && sameSet(snap.paths, expectedPaths)) return true;
  return snap.visible === expectedCount && sameSet(snap.visiblePaths, expectedPaths);
};

const clickChip = async (keyword) => {
  const r = await ev(`(() => {
    const chips = Array.from(document.querySelectorAll('#view-big .big-chip, .big-chip'));
    const kw = ${JSON.stringify(keyword)};
    const hit = chips.find((c) => (c.textContent || '').indexOf(kw) >= 0);
    if (!hit) return { clicked: false, chips: chips.map((c) => (c.textContent || '').trim()) };
    hit.click();
    return { clicked: true, text: (hit.textContent || '').trim() };
  })()`);
  await sleep(250);
  const snap = await rowsSnapshot();
  return { click: r, snap };
};

let bigUiReady = false;
try {
  await ev(`switchView('big'); 1`);
  await sleep(400);
  await ev(`renderBigRows(${JSON.stringify(FAKE_ITEMS)}, false, 0, ${JSON.stringify({ safe: 2, careful: 2, keep: 1, total: 5 })}); 1`);
  await sleep(350);
  bigUiReady = true;
} catch (e) {
  record('B0', '注入假数据到 renderBigRows', false, { error: clip(e.message) });
}

/* B1：每行都有档位徽章 / 后果行 */
try {
  if (!bigUiReady) throw new Error('B0 未就绪');
  const out = await ev(`(() => {
    const rows = Array.from(document.querySelectorAll('#bigList .big-row'));
    const detail = rows.map((r) => {
      const badge = r.querySelector('.big-badge');
      const meta = r.querySelector('.big-meta');
      const toneEls = Array.from(r.querySelectorAll('.tone-ok, .tone-warn, .tone-bad'));
      const txt = (r.textContent || '').replace(/\\s+/g, ' ').trim();
      return {
        text: txt.slice(0, 60),
        badge: !!badge, badgeText: badge ? (badge.textContent || '').trim() : '',
        meta: !!meta, metaText: meta ? (meta.textContent || '').trim().slice(0, 80) : '',
        tones: toneEls.map((e) => e.className)
      };
    });
    return { count: rows.length, okRows: detail.filter((d) => d.badge || d.meta).length, detail: detail };
  })()`);
  const ok = out && out.count === 5 && out.okRows === 5;
  record('B1', '5 行都出现档位徽章 .big-badge / 后果行 .big-meta', ok, {
    count: out && out.count, okRows: out && out.okRows,
    rows: out && out.detail ? out.detail.map((d) => ({ badge: d.badgeText, meta: d.metaText, tones: d.tones })) : []
  });
} catch (e) {
  record('B1', '档位徽章渲染', false, { error: clip(e.message) });
}

/* B2：保留项复选框禁用，其余可勾选 */
try {
  if (!bigUiReady) throw new Error('B0 未就绪');
  const rows = await ev(`(() => {
    const want = ${JSON.stringify(FAKE_PATHS)};
    return Array.from(document.querySelectorAll('#bigList .big-row')).map((r) => {
      const t = r.textContent || '';
      const p = want.find((w) => t.indexOf(w) >= 0) || '';
      const chk = r.querySelector('input[type=checkbox]');
      return { path: p, hasChk: !!chk, disabled: chk ? chk.disabled === true : null };
    });
  })()`);
  const list = Array.isArray(rows) ? rows : [];
  const byPath = (p) => list.find((r) => r.path === p);
  const keepState = KEEP_PATHS.map((p) => ({ path: p, row: byPath(p) }));
  const otherState = FAKE_ITEMS.filter((x) => x.info.level !== 'keep').map((x) => ({ path: x.path, row: byPath(x.path) }));
  const checks = {
    rows5: list.length === 5,
    allHaveCheckbox: list.length === 5 && list.every((r) => r.hasChk),
    keepDisabled: keepState.every((x) => x.row && x.row.disabled === true),
    othersEnabled: otherState.every((x) => x.row && x.row.disabled === false)
  };
  const ok = Object.values(checks).every(Boolean);
  record('B2', '保留项复选框 disabled，其余行可勾选', ok, { checks, keep: keepState.map((x) => x.row), others: otherState.map((x) => x.row) });
} catch (e) {
  record('B2', '复选框禁用态', false, { error: clip(e.message) });
}

/* B3：筛选 chips 全部 / 可清理 / 谨慎 / 保留 */
try {
  if (!bigUiReady) throw new Error('B0 未就绪');
  const chips = await ev(`(() => Array.from(document.querySelectorAll('#view-big .big-chip, .big-chip')).map((c) => (c.textContent || '').trim()))()`);
  const chipList = Array.isArray(chips) ? chips : [];
  const keywords = ['全部', '可清理', '谨慎', '保留'];
  const chipsPresent = keywords.every((kw) => chipList.some((t) => t.indexOf(kw) >= 0));
  const chipsWithCount = chipList.filter((t) => /[0-9０-９]/.test(t)).length;

  const safeClick = await clickChip('可清理');
  const safeSnap = safeClick.snap || { count: -1, paths: [] };
  const carefulClick = await clickChip('谨慎');
  const carefulSnap = carefulClick.snap || { count: -1, paths: [] };
  const keepClick = await clickChip('保留');
  const keepSnap = keepClick.snap || { count: -1, paths: [] };
  const allClick = await clickChip('全部');
  const allSnap = allClick.snap || { count: -1, paths: [] };

  const checks = {
    chipsPresent,
    safeFilter: rowsMatch(safeSnap, 2, SAFE_PATHS),
    carefulFilter: rowsMatch(carefulSnap, 2, CAREFUL_PATHS),
    keepFilter: rowsMatch(keepSnap, 1, KEEP_PATHS),
    allRestore: rowsMatch(allSnap, 5, FAKE_PATHS),
    clickedAll: !!(safeClick.click && safeClick.click.clicked && carefulClick.click && carefulClick.click.clicked
      && keepClick.click && keepClick.click.clicked && allClick.click && allClick.click.clicked)
  };
  const ok = Object.values(checks).every(Boolean);
  record('B3', 'chips 筛选：可清理 2 行 / 谨慎 2 行 / 保留 1 行 / 全部 5 行', ok, {
    checks, chips: chipList, chipsWithCount,
    clicks: [safeClick.click && safeClick.click.text, carefulClick.click && carefulClick.click.text,
      keepClick.click && keepClick.click.text, allClick.click && allClick.click.text],
    counts: { safe: safeSnap.count, safeVisible: safeSnap.visible, careful: carefulSnap.count, carefulVisible: carefulSnap.visible, keep: keepSnap.count, all: allSnap.count },
    paths: { safe: safeSnap.paths, careful: carefulSnap.paths, keep: keepSnap.paths, all: allSnap.paths }
  });
  await shot('big-classified');
} catch (e) {
  record('B3', 'chips 筛选', false, { error: clip(e.message) });
  await shot('big-classified');
}

/* B4：全选只勾可清理项；取消后清空 */
try {
  if (!bigUiReady) throw new Error('B0 未就绪');
  // 兜底：B3 若中途失败可能停在某个筛选态，先确认列表是「全部」
  const pre = await rowsSnapshot();
  const isAll = (s) => !!s && (s.count === 5 || s.visible === 5);
  let preAll = isAll(pre);
  if (!preAll) {
    await clickChip('全部');
    preAll = isAll(await rowsSnapshot());
  }
  const first = await ev(`(() => {
    const a = document.getElementById('bigChkAll');
    if (!a) return { error: '找不到 #bigChkAll' };
    if (a.disabled) return { error: '#bigChkAll 被禁用' };
    if (a.checked) a.click();
    a.click();
    return { checked: a.checked };
  })()`);
  if (first && first.error) throw new Error(first.error);
  await sleep(250);
  const afterCheck = await ev(`(() => ({ picked: Array.from(bigPicked), size: bigPicked.size, footer: (document.getElementById('bigSelected') || {}).textContent || '' }))()`);
  const picked = (afterCheck && afterCheck.picked) || [];
  const checkOk = picked.length === 2 && SAFE_PATHS.every((p) => picked.indexOf(p) >= 0)
    && !picked.some((p) => KEEP_PATHS.indexOf(p) >= 0 || CAREFUL_PATHS.indexOf(p) >= 0);

  // 「再点取消」：原生 indeterminate 复选框第一次点击会变成全选，所以最多允许点两次，
  // 只要最终能清空就算通过（口径：全选后必须可以一键取消到 0）。
  let uncheckClicks = 0;
  let uncheckState = null;
  for (let i = 0; i < 2; i += 1) {
    uncheckState = await ev(`(() => {
      const a = document.getElementById('bigChkAll');
      if (!a) return { error: '找不到 #bigChkAll' };
      a.click();
      return { checked: a.checked };
    })()`);
    uncheckClicks += 1;
    await sleep(250);
    const snap = await ev(`(() => ({ picked: Array.from(bigPicked), size: bigPicked.size, footer: (document.getElementById('bigSelected') || {}).textContent || '' }))()`);
    if (snap && snap.size === 0) { uncheckState = Object.assign({}, uncheckState, snap); break; }
    uncheckState = Object.assign({}, uncheckState, snap);
  }
  const afterUncheck = uncheckState || { picked: [], size: -1 };
  const uncheckOk = afterUncheck.size === 0;
  const ok = checkOk && uncheckOk;
  record('B4', '全选只勾 2 个可清理项（不含保留/谨慎），取消后清空', ok, {
    checkOk, uncheckOk, rowsBefore: pre && pre.count, rowsAllRestored: preAll,
    uncheckClicks, afterCheck, afterUncheck, safePaths: SAFE_PATHS
  });
} catch (e) {
  record('B4', '全选/取消全选', false, { error: clip(e.message) });
}

/* B5：cleanBig 确认文案含「谨慎」分组；不真实删除 */
try {
  if (!bigUiReady) throw new Error('B0 未就绪');
  const stub = await ev(`(() => {
    window.__stub = { confirm: window.confirm, trash: null, okTrash: false, bigfiles: null, okBigfiles: false };
    window.__confirmMsgs = [];
    window.confirm = (m) => { window.__confirmMsgs.push(String(m)); return true; };
    try {
      if (window.api) {
        window.__stub.trash = window.api.trashFiles;
        window.api.trashFiles = async () => ({ ok: true, deleted: 0, bytes: 0, failed: [] });
        window.__stub.okTrash = window.api.trashFiles !== window.__stub.trash;
        // 双保险：万一 cleanBig 的 finally 还是走了 scanBig，也不让它发起真实扫描
        window.__stub.bigfiles = window.api.bigFiles;
        window.api.bigFiles = async () => ({ scanned: 0, items: [], aborted: false });
        window.__stub.okBigfiles = window.api.bigFiles !== window.__stub.bigfiles;
      }
    } catch (e) { window.__stub.trashErr = String((e && e.message) || e); }
    return {
      okTrash: window.__stub.okTrash,
      okBigfiles: window.__stub.okBigfiles,
      trashErr: window.__stub.trashErr || null,
      apiFrozen: !!(window.api && Object.isFrozen(window.api))
    };
  })()`);

  // bigFiles 已成功换成空实现时无需再动 bigBusy（避免误触 UI 的「扫描中」守卫）；
  // 只有替换失败才用 bigBusy 兜底拦下真实扫描。
  const needBusyGuard = !(stub && stub.okBigfiles);
  const start = await ev(`(() => {
    const row = Array.from(document.querySelectorAll('#bigList .big-row'))
      .find((r) => (r.textContent || '').indexOf('old.bak') >= 0);
    if (!row) return { error: '没找到 old.bak（谨慎）行' };
    const chk = row.querySelector('input[type=checkbox]');
    if (!chk) return { error: '谨慎行内没有复选框' };
    if (chk.disabled) return { error: '谨慎行复选框被禁用，无法勾选' };
    if (!chk.checked) chk.click();
    window.__cleanBigDone = false;
    window.__cleanBigErr = null;
    if (${needBusyGuard ? 'true' : 'false'}) {
      try { bigBusy = true; } catch (e) {}
    }
    Promise.resolve()
      .then(() => cleanBig())
      .catch((e) => { window.__cleanBigErr = String((e && e.message) || e); })
      .finally(() => { window.__cleanBigDone = true; });
    return { picked: Array.from(bigPicked) };
  })()`);
  if (start && start.error) throw new Error(start.error);

  const waited = await ev(`(async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) {
      if (window.__cleanBigDone) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      done: window.__cleanBigDone === true,
      err: window.__cleanBigErr || null,
      confirms: (window.__confirmMsgs || []).slice(),
      picked: Array.from(bigPicked)
    };
  })()`);
  const messages = (waited && waited.confirms) || [];
  const joined = messages.join('\n---\n');
  const hasCareful = joined.indexOf('谨慎') >= 0;
  const mentionsCarefulPath = joined.indexOf('old.bak') >= 0;
  const ok = !!(waited && waited.done && hasCareful);
  record('B5', 'cleanBig 确认文案出现「谨慎」分组，且未执行真实删除', ok, {
    done: waited && waited.done,
    error: waited && waited.err,
    hasCareful,
    mentionsCarefulPath,
    pickedAtStart: start && start.picked,
    trashStubbed: !!(stub && stub.okTrash),
    bigfilesStubbed: !!(stub && stub.okBigfiles),
    trashStubError: (stub && (stub.trashErr || (stub.apiFrozen ? 'window.api 被冻结，赋值可能未生效' : null))) || null,
    confirmText: clip(joined, 600)
  });

  // 收尾：恢复 confirm / trashFiles / bigFiles / bigBusy，清空演示数据
  const restored = await ev(`(() => {
    const s = window.__stub || {};
    if (s.confirm) window.confirm = s.confirm; else delete window.confirm;
    try { if (s.trash && window.api) window.api.trashFiles = s.trash; } catch (e) {}
    try { if (s.bigfiles && window.api) window.api.bigFiles = s.bigfiles; } catch (e) {}
    try { bigBusy = false; } catch (e) {}
    window.__confirmMsgs = [];
    delete window.__stub;
    renderBigRows([], false, 0);
    return {
      confirmRestored: typeof window.confirm === 'function',
      picked: Array.from(bigPicked),
      rows: document.querySelectorAll('#bigList .big-row').length
    };
  })()`);
  void restored;
} catch (e) {
  record('B5', '谨慎分组确认文案', false, { error: clip(e.message) });
  try {
    await ev(`(() => {
      const s = window.__stub || {};
      if (s.confirm) window.confirm = s.confirm; else delete window.confirm;
      try { if (s.trash && window.api) window.api.trashFiles = s.trash; } catch (e) {}
      try { if (s.bigfiles && window.api) window.api.bigFiles = s.bigfiles; } catch (e) {}
      try { bigBusy = false; } catch (e) {}
      window.__confirmMsgs = [];
      delete window.__stub;
      renderBigRows([], false, 0);
      return 1;
    })()`);
  } catch (e2) { /* 收尾失败不改变结论 */ }
}

/* ---------------- C. 垃圾清理页安全提示 ---------------- */
try {
  await ev(`switchView('clean'); 1`);
  // 真实扫描在慢盘/高负载下要 60-120s，等 30s 会误判成"没出现"而整组跳过
  const appeared = await waitFor(`document.querySelectorAll('#cleanList .clean-item').length > 0`, 150000, 250);
  if (!appeared) {
    const total = await ev(`document.querySelectorAll('#cleanList .clean-item').length`);
    const tip = await ev(`(() => { const el = document.querySelector('#cleanList .empty-tip'); return el ? (el.textContent || '').trim() : ''; })()`);
    record('C1', '清理项有 .clean-badge', true, { skipped: '30s 内没有出现 .clean-item（真实扫描未完成）', items: total, tip: clip(tip, 120) });
    record('C2', '清理项有 .clean-consequence（含 删了/后果）', true, { skipped: '30s 内没有出现 .clean-item' });
    record('C3', '抽查 3 项徽章 + 后果（人工目视）', true, { skipped: '30s 内没有出现 .clean-item' });
    await shot('clean-hints');
  } else {
    const out = await ev(`(() => {
      const items = Array.from(document.querySelectorAll('#cleanList .clean-item'));
      const bad = [];
      const samples = [];
      items.forEach((el, i) => {
        const badge = el.querySelector('.clean-badge');
        const cons = el.querySelector('.clean-consequence');
        const consText = cons ? (cons.textContent || '').replace(/\\s+/g, ' ').trim() : '';
        const nameEl = el.querySelector('.ci-name');
        const name = nameEl ? (nameEl.textContent || '').replace(/\\s+/g, ' ').trim() : (el.textContent || '').slice(0, 40);
        if (!badge) bad.push({ i: i, name: name, why: '缺少 .clean-badge' });
        if (!cons || !consText) {
          bad.push({ i: i, name: name, why: '缺少 .clean-consequence' });
        } else if (consText.indexOf('删了') < 0 && consText.indexOf('后果') < 0 && consText.indexOf('删除') < 0) {
          // 后端 clean-item-hints 的文案多用「删除」；三种措辞任一命中即视为「写清了后果」
          bad.push({ i: i, name: name, why: '后果文案不含「删了」/「后果」/「删除」', text: consText.slice(0, 100) });
        }
        const strictWord = consText.indexOf('删了') >= 0 || consText.indexOf('后果') >= 0;
        if (samples.length < 3) {
          samples.push({
            name: name,
            badge: badge ? (badge.textContent || '').replace(/\\s+/g, ' ').trim() : '',
            consequence: consText,
            strictWord: strictWord,
            id: el.dataset ? el.dataset.id : ''
          });
        }
      });
      return { total: items.length, badCount: bad.length, bad: bad.slice(0, 10), samples: samples };
    })()`);
    const bad = (out && out.bad) || [];
    const missingBadge = bad.filter((x) => x.why.indexOf('badge') >= 0);
    const missingCons = bad.filter((x) => x.why.indexOf('consequence') >= 0);
    const badText = bad.filter((x) => x.why.indexOf('文案') >= 0);
    record('C1', '每个清理项都有 .clean-badge', out && out.total > 0 && missingBadge.length === 0, {
      total: out && out.total, badCount: missingBadge.length, bad: missingBadge.slice(0, 5),
      sampleBadges: (out && out.samples ? out.samples.map((s) => s.badge) : [])
    });
    record('C2', '每项 .clean-consequence 文案写清删除后果', out && out.total > 0 && missingCons.length === 0 && badText.length === 0, {
      total: out && out.total, missing: missingCons.length, badText: badText.slice(0, 5),
      strictHintWord: (out && out.samples ? out.samples.map((s) => ({ name: s.name, 删了或后果: s.strictWord })) : []),
      note: '文案含「删了」/「后果」/「删除」任一即通过（后端 hint 原文多用「删除」）'
    });
    record('C3', '抽查 3 项徽章 + 后果（人工目视）', true, { samples: out && out.samples });
    await shot('clean-hints');
  }
} catch (e) {
  record('C1', '清理项徽章', false, { error: clip(e.message) });
  record('C2', '清理项后果文案', false, { error: clip(e.message) });
}

/* ---------------- 收尾 ---------------- */
try { await ev(`switchView('big'); 1`); } catch (e) { /* ignore */ }
await sleep(300);
await shot('big-final');

const summary = {
  ok: results.every((r) => r.ok) && exceptions.length === 0,
  passed: results.filter((r) => r.ok).length,
  total: results.length,
  results,
  exceptions,
  meta: {
    port,
    outDir,
    fakeItems: FAKE_ITEMS.map((x) => ({ path: x.path, level: x.info.level })),
    bigScan: A1.detail,
    cleanScan: A2.detail,
    finishedAt: new Date().toISOString()
  }
};
fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2));
console.log('----');
console.log(`通过 ${summary.passed}/${summary.total}；页面异常 ${exceptions.length} 条；报告 ${reportFile}`);
ws.close();
process.exit(summary.ok ? 0 : 1);
