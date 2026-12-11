'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_LIMIT = 200;
const FILE_RE = /^audit-(\d{6})(?:-(\d+))?\.jsonl$/;

// ---- HMAC 链常量 ----
const KEY_FILE = 'audit.key';
const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;
const SIG_RE = /^[0-9a-fA-F]{64}$/;
const ZERO_SIG = '0'.repeat(64);
// 读文件尾部时取多少字节：足够覆盖一条正常审计记录，避免每次 log() 都整文件扫描
const TAIL_BYTES = 64 * 1024;
// 固定字段顺序：sig 的 HMAC 输入依赖它，绝不能依赖对象字面量的书写顺序去猜
const CANONICAL_KEYS = ['action', 'target', 'result', 'detail', 'user', 'ts'];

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

// ---------------------------------------------------------------------------
// HMAC 密钥：auditDir()\audit.key，32 字节随机数（64 位小写 hex）
// ---------------------------------------------------------------------------

function keyPath(dir) {
  return path.join(dir, KEY_FILE);
}

/** 只读取、不创建：verify() 用。state 为 ok / missing / invalid / unreadable。 */
function readKey(dir) {
  const file = keyPath(dir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const missing = e && e.code === 'ENOENT';
    return { state: missing ? 'missing' : 'unreadable', key: null, file };
  }
  const hex = String(raw).trim();
  if (!KEY_HEX_RE.test(hex)) return { state: 'invalid', key: null, file };
  return { state: 'ok', key: Buffer.from(hex, 'hex'), file };
}

/** 生成并落盘新密钥；mode 0o600 在 POSIX 上生效，Windows 上仅尽力而为（见 README 说明）。 */
function writeKey(dir) {
  const file = keyPath(dir);
  const hex = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, hex, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch (e) {
    // Windows 的 chmod 只能切换只读位，ACL 由 %APPDATA% 目录继承，忽略失败
  }
  return { key: Buffer.from(hex, 'hex'), file, hex };
}

/**
 * 取当前密钥，缺失/损坏时重建。
 * @returns {{key: Buffer, file: string, reset: boolean}}
 *   reset=true 表示"原本有密钥但不可用"，调用方需要补一条 audit-key-reset。
 */
function ensureKey(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const found = readKey(dir);
  if (found.key) return { key: found.key, file: found.file, reset: false };
  const created = writeKey(dir);
  // 首次使用（文件不存在）不算"重置"，只有损坏/不可读才记录 key-reset
  return { key: created.key, file: created.file, reset: found.state !== 'missing' };
}

// ---------------------------------------------------------------------------
// 链上工具：canonical payload / 签名 / 文件尾 sig
// ---------------------------------------------------------------------------

/** 固定字段顺序的签名载荷（不含 sig/prev）。 */
function canonicalPayload(entry) {
  return {
    action: entry.action,
    target: entry.target,
    result: entry.result,
    detail: entry.detail,
    user: entry.user,
    ts: entry.ts,
  };
}

function signPayload(key, prev, payload) {
  return crypto.createHmac('sha256', key).update(prev + JSON.stringify(payload), 'utf8').digest('hex');
}

/** 常量时间比较两个 hex 签名（大小写不敏感）。 */
function sameSig(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left.toLowerCase(), 'latin1');
  const b = Buffer.from(right.toLowerCase(), 'latin1');
  if (a.length !== b.length || a.length === 0) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

function readTailText(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return '';
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.allocUnsafe(size - start);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    return buf.subarray(0, read).toString('utf8');
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (e) {
        // ignore
      }
    }
  }
}

function lastNonEmptyLine(text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const text2 = lines[i].trim();
    if (text2) return text2;
  }
  return null;
}

/** 文件最后一条非空行；尾窗口切断了超长行时退回整文件读取。 */
function readLastLine(file) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  if (size === 0) return null;
  let line = lastNonEmptyLine(readTailText(file));
  if (line && size > TAIL_BYTES) {
    try {
      JSON.parse(line);
    } catch (e) {
      line = lastNonEmptyLine(fs.readFileSync(file, 'utf8'));
    }
  }
  return line;
}

/** 文件末行的 sig（小写 hex），取不到或不合法返回 null。 */
function lastSigInFile(file) {
  const line = readLastLine(file);
  if (!line) return null;
  try {
    const value = JSON.parse(line);
    if (value && typeof value === 'object' && typeof value.sig === 'string' && SIG_RE.test(value.sig)) {
      return value.sig.toLowerCase();
    }
  } catch (e) {
    // 末行不是 JSON（旧格式/被截断），视为无法续链
  }
  return null;
}

/**
 * 下一条记录应该使用的 prev：
 * 1) 目标文件末行的 sig；
 * 2) 否则取更早文件（上月/更早分片）末行的 sig，保证跨文件连续；
 * 3) 整条链的第一条记录用 64 个 0。
 */
function chainTip(dir, file) {
  const own = lastSigInFile(file);
  if (own) return own;
  const files = listFiles(dir, null);
  const index = files.indexOf(file);
  const prior = index >= 0 ? files.slice(0, index) : files.filter((item) => item !== file);
  for (let i = prior.length - 1; i >= 0; i -= 1) {
    const sig = lastSigInFile(prior[i]);
    if (sig) return sig;
  }
  return ZERO_SIG;
}

/** 追加一行到目标分片，返回落盘位置与链信息。 */
function appendEntry(dir, key, payload) {
  const file = pickFile(dir, monthKey(new Date()));
  const prev = chainTip(dir, file);
  const canonical = canonicalPayload(payload);
  const sig = signPayload(key, prev, canonical);
  const record = {
    ts: canonical.ts,
    action: canonical.action,
    target: canonical.target,
    result: canonical.result,
    detail: canonical.detail,
    user: canonical.user,
    prev,
    sig,
  };
  fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  return { file, prev, sig };
}

// 防止 key-reset 记录自身再次触发 key 重建时无限递归
let keyResetInFlight = false;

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
  const result = event.result;
  if (result !== 'ok' && result !== 'fail' && result !== 'warn') {
    throw new Error('审计事件 result 必须为 ok、fail 或 warn');
  }
  return {
    ts: new Date().toISOString(),
    action,
    target: toText(event.target),
    result,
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
 * 追加一条审计事件（HMAC 链）。
 * 调用签名与旧版完全一致；任何失败都通过返回值报告，不向调用方抛错。
 * @returns {{ok: boolean, file: string, sig?: string, prev?: string, error?: string}}
 */
function log(event) {
  let file = '';
  try {
    const entry = normalizeEvent(event);
    const dir = auditDir();
    fs.mkdirSync(dir, { recursive: true });
    const state = ensureKey(dir);
    if (state.reset && !keyResetInFlight) {
      // 旧密钥丢失/损坏：先用新密钥补一条审计事件，再写本次业务事件。
      // 补记失败不得影响业务事件落盘，因此单独 try/catch。
      keyResetInFlight = true;
      try {
        appendEntry(dir, state.key, {
          ts: new Date().toISOString(),
          action: 'audit-key-reset',
          target: state.file,
          result: 'warn',
          detail: '审计密钥缺失或损坏，已重新生成；此前记录无法再校验',
          user: 'system',
        });
      } catch (e) {
        // 忽略，主事件继续尝试
      } finally {
        keyResetInFlight = false;
      }
    }
    const written = appendEntry(dir, state.key, entry);
    return { ok: true, file: written.file, prev: written.prev, sig: written.sig };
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

/** 从已解析的行里还原签名载荷；缺字段/类型不对返回 null（兼容旧的无 sig 行）。 */
function canonicalFromValue(value) {
  for (const key of CANONICAL_KEYS) {
    if (typeof value[key] !== 'string') return null;
  }
  return canonicalPayload(value);
}

function brokenResult(files, lines, file, line, reason, lastSig) {
  return { ok: false, files, lines, brokenAt: { file, line, reason }, lastSig: lastSig || null };
}

/**
 * 校验整条 HMAC 链（所有月份/分片文件，旧→新）。
 * 不抛错：文件、密钥、JSON 的任何异常都转成返回值。
 * @returns {{ok:boolean, files:number, lines:number, brokenAt:null|{file:string,line:number,reason:string}, lastSig:string|null, reason?:string}}
 */
function verify() {
  const dir = auditDir();
  let files = [];
  try {
    files = listFiles(dir, null);
  } catch (e) {
    files = [];
  }

  // 第一遍：只解析，收集每行位置与"是否带签名"。
  // 兼容旧数据：启用签名之前写入的行没有 sig/prev，视为签名前的历史，跳过不校验。
  const entries = [];
  let signedCount = 0;
  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      return brokenResult(files.length, 0, file, 0, 'bad-line', null);
    }
    const parts = String(raw).split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      const text = parts[i].replace(/\r/g, '').trim();
      if (!text) continue;
      const lineNo = i + 1;
      let value;
      try {
        value = JSON.parse(text);
      } catch (e) {
        return brokenResult(files.length, 0, file, lineNo, 'bad-json', null);
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return brokenResult(files.length, 0, file, lineNo, 'bad-line', null);
      }
      const signed = typeof value.sig === 'string' && SIG_RE.test(value.sig)
        && typeof value.prev === 'string' && SIG_RE.test(value.prev);
      if (signed) signedCount += 1;
      entries.push({ file, lineNo, value, signed });
    }
  }

  // 全是签名前的旧记录：不算失败，明确告诉界面"尚未启用签名"
  if (signedCount === 0) {
    return { ok: true, reason: 'unsigned', files: files.length, lines: 0, brokenAt: null, lastSig: null };
  }

  const keyState = readKey(dir);
  if (!keyState.key) {
    return { ok: false, reason: 'no-key', files: files.length, lines: 0, brokenAt: null, lastSig: null };
  }
  const key = keyState.key;
  let prevSig = null; // 上一条已通过校验的 sig；链首为 64 个 0
  let lines = 0;

  // 第二遍：只校验带签名的行，链首必须从 64 个 0 开始
  for (const item of entries) {
    if (!item.signed) continue;
    const { file, lineNo, value } = item;
    const payload = canonicalFromValue(value);
    if (!payload) {
      return brokenResult(files.length, lines, file, lineNo, 'bad-line', prevSig);
    }
    const expectedPrev = prevSig === null ? ZERO_SIG : prevSig;
    if (value.prev.toLowerCase() !== expectedPrev) {
      return brokenResult(files.length, lines, file, lineNo, 'prev-mismatch', prevSig);
    }
    const actual = signPayload(key, value.prev, payload);
    if (!sameSig(actual, value.sig)) {
      return brokenResult(files.length, lines, file, lineNo, 'sig-mismatch', prevSig);
    }
    prevSig = value.sig.toLowerCase();
    lines += 1;
  }
  return { ok: true, files: files.length, lines, brokenAt: null, lastSig: prevSig };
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

module.exports = { log, query, exportTo, verify };
