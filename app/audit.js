'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_LIMIT = 200;
const FILE_RE = /^audit-(\d{6})(?:-(\d+))?\.jsonl$/;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function monthKey(date) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}`;
}

// 审计目录：默认 %APPDATA%\safe-center\audit，测试可用环境变量覆盖
function auditDir() {
  const override = process.env.SAFECENTER_AUDIT_DIR;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'safe-center', 'audit');
}

function monthFile(dir, month, index) {
  const name = index <= 1 ? `audit-${month}.jsonl` : `audit-${month}-${index}.jsonl`;
  return path.join(dir, name);
}

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

// 列出审计文件；months 为 null 时列出全部
function listFiles(dir, months) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  const allowed = months ? new Set(months) : null;
  return names
    .map((name) => ({ name, match: FILE_RE.exec(name) }))
    .filter((item) => item.match && (!allowed || allowed.has(item.match[1])))
    .sort((a, b) => {
      if (a.match[1] !== b.match[1]) return a.match[1] < b.match[1] ? -1 : 1;
      return Number(a.match[2] || 1) - Number(b.match[2] || 1);
    })
    .map((item) => path.join(dir, item.name));
}

function readEntries(files) {
  const entries = [];
  let seq = 0;
  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      let value;
      try {
        value = JSON.parse(text);
      } catch (e) {
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const ts = typeof value.ts === 'string' ? Date.parse(value.ts) : NaN;
      if (!Number.isFinite(ts)) continue;
      entries.push({ value, ts, seq });
      seq += 1;
    }
  }
  return entries;
}

function newestFirst(a, b) {
  return b.ts - a.ts || b.seq - a.seq;
}

function toText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch (e) {
      return String(value);
    }
  }
  return String(value);
}

function normalizeEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new Error('审计事件必须是对象');
  }
  const action = typeof event.action === 'string' ? event.action.trim() : '';
  if (!action) throw new Error('审计事件缺少 action');
  if (event.result !== 'ok' && event.result !== 'fail') {
    throw new Error('审计事件 result 必须为 ok 或 fail');
  }
  return {
    ts: new Date().toISOString(),
    action,
    target: toText(event.target),
    result: event.result,
    detail: toText(event.detail),
    user: toText(event.user),
  };
}

// 选择未达 20MB 的分片
function pickFile(dir, month) {
  for (let index = 1; index <= 9999; index += 1) {
    const file = monthFile(dir, month, index);
    let size = 0;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) throw new Error('审计日志路径不是文件');
      size = stat.size;
    } catch (e) {
      if (e && e.code === 'ENOENT') return file;
      throw e;
    }
    if (size < MAX_FILE_BYTES) return file;
  }
  throw new Error('审计日志分片数量超出上限');
}

function parseBound(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? NaN : time;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') {
    const time = Date.parse(value);
    return Number.isNaN(time) ? NaN : time;
  }
  return NaN;
}

function normalizeLimit(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_LIMIT;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit < 0) return DEFAULT_LIMIT;
  return Math.floor(limit);
}

/**
 * 追加一条审计事件。
 * @returns {{ok: boolean, file: string, error?: string}}
 */
function log(event) {
  let file = '';
  try {
    const entry = normalizeEvent(event);
    const dir = auditDir();
    fs.mkdirSync(dir, { recursive: true });
    file = pickFile(dir, monthKey(new Date()));
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
    return { ok: true, file };
  } catch (err) {
    return { ok: false, file, error: `写入审计日志失败：${errorText(err)}` };
  }
}

/**
 * 查询当月与上月的审计事件，按时间倒序。
 */
function query(options = {}) {
  try {
    const opts = options && typeof options === 'object' ? options : {};
    const from = parseBound(opts.from);
    const to = parseBound(opts.to);
    if (Number.isNaN(from) || Number.isNaN(to)) return [];
    if (from !== null && to !== null && from > to) return [];
    const limit = normalizeLimit(opts.limit);
    const now = new Date();
    const months = [
      monthKey(now),
      monthKey(new Date(now.getFullYear(), now.getMonth() - 1, 1)),
    ];
    return readEntries(listFiles(auditDir(), months))
      .filter((entry) => (from === null || entry.ts >= from) && (to === null || entry.ts <= to))
      .sort(newestFirst)
      .slice(0, limit)
      .map((entry) => entry.value);
  } catch (e) {
    return [];
  }
}

/**
 * 将全部审计事件导出为 JSON 数组文件。
 * @returns {{ok: boolean, count: number, file: string, error?: string}}
 */
function exportTo(filePath) {
  let file = '';
  try {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error('导出路径不能为空');
    }
    file = path.resolve(filePath);
    const entries = readEntries(listFiles(auditDir(), null))
      .sort(newestFirst)
      .map((entry) => entry.value);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(entries, null, 2), 'utf8');
    return { ok: true, count: entries.length, file };
  } catch (err) {
    return { ok: false, count: 0, file, error: `导出审计日志失败：${errorText(err)}` };
  }
}

module.exports = { log, query, exportTo };
