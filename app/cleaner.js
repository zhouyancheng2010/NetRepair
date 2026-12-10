'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

// 深度清理：只清理“可再生”缓存，不碰用户文档
function categories() {
  const L = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const R = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const W = process.env.SystemRoot || 'C:\\Windows';
  const T = process.env.TEMP || path.join(L, 'Temp');
  return [
    { key: 'userTemp', label: '用户临时文件', paths: [T], risk: 'safe', recommended: true },
    { key: 'thumbCache', label: '缩略图缓存', paths: [path.join(L, 'Microsoft', 'Windows', 'Explorer')], risk: 'safe', recommended: true },
    { key: 'sysLogs', label: '系统日志(7天前)', paths: [path.join(W, 'Logs', 'CBS'), path.join(W, 'Logs', 'DISM')], risk: 'safe', recommended: false, onlyOlderDays: 7 },
    { key: 'winOld', label: '旧系统备份(Windows.old)', paths: [path.join(W, '..', 'Windows.old')], risk: 'advanced', recommended: false },
    { key: 'winTemp', recommended: true, risk: 'safe', label: 'Windows 临时文件', paths: [path.join(W, 'Temp')] },
    { key: 'winUpdate', recommended: true, risk: 'safe', label: 'Windows 更新缓存', paths: [path.join(W, 'SoftwareDistribution', 'Download')] },
    { key: 'deliveryOpt', recommended: true, risk: 'safe', label: '传递优化缓存', paths: [path.join(W, 'ServiceProfiles', 'NetworkService', 'AppData', 'Local', 'Microsoft', 'Windows', 'DeliveryOptimization')] },
    { key: 'crashDumps', recommended: true, risk: 'safe', label: '崩溃转储', paths: [path.join(L, 'CrashDumps')] },
    { key: 'npm', recommended: true, risk: 'safe', label: 'npm 缓存', paths: [path.join(L, 'npm-cache'), path.join(R, 'npm-cache')] },
    { key: 'pip', recommended: true, risk: 'safe', label: 'pip 缓存', paths: [path.join(L, 'pip', 'Cache')] },
    { key: 'electron', recommended: true, risk: 'safe', label: 'Electron 缓存', paths: [path.join(L, 'electron'), path.join(L, 'electron-builder', 'Cache')] },
    { key: 'chrome', recommended: true, risk: 'safe', label: 'Chrome 缓存', paths: [path.join(L, 'Google', 'Chrome', 'User Data', 'Default', 'Cache'), path.join(L, 'Google', 'Chrome', 'User Data', 'Default', 'Code Cache')] },
    { key: 'edge', recommended: true, risk: 'safe', label: 'Edge 缓存', paths: [path.join(L, 'Microsoft', 'Edge', 'User Data', 'Default', 'Cache'), path.join(L, 'Microsoft', 'Edge', 'User Data', 'Default', 'Code Cache')] }
  ];
}

function sizeOf(p) {
  let bytes = 0;
  let files = 0;
  const st = fs.statSync(p, { throwIfNoEntry: false });
  if (!st) return { bytes: 0, files: 0 };
  if (st.isFile()) return { bytes: st.size, files: 1 };
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      const full = path.join(cur, e.name);
      try {
        if (e.isDirectory()) stack.push(full);
        else if (e.isFile()) { bytes += fs.statSync(full).size; files++; }
      } catch (err) {}
    }
  }
  return { bytes, files };
}

function scan() {
  const out = [];
  for (const c of categories()) {
    let bytes = 0, files = 0;
    for (const p of c.paths) { try { const s = sizeOf(p); bytes += s.bytes; files += s.files; } catch (e) {} }
    out.push({ key: c.key, label: c.label, bytes, files, risk: c.risk || 'safe', recommended: c.recommended !== false });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

function rmContents(p) {
  let removed = 0;
  let ents = [];
  try { ents = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { return 0; }
  for (const e of ents) {
    const full = path.join(p, e.name);
    const s = sizeOf(full);
    try { fs.rmSync(full, { recursive: true, force: true, maxRetries: 2 }); removed += s.bytes; } catch (err) {}
  }
  return removed;
}

function clean(keys) {
  const want = Array.isArray(keys) && keys.length ? new Set(keys) : null;
  let freed = 0;
  const done = [];
  for (const c of categories()) {
    if (want && !want.has(c.key)) continue;
    let f = 0;
    for (const p of c.paths) f += rmContents(p);
    if (f > 0) { freed += f; done.push({ key: c.key, label: c.label, freed: f }); }
  }
  return { ok: true, freed, done };
}

module.exports = { scan, clean, categories };
