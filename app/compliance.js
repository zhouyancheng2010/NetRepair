'use strict';

// 合规护栏：首次使用授权确认 + 本地留痕 + 敏感字段脱敏
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CONSENT_DIR = 'safe-center';
const CONSENT_NAME = 'consent.json';
const CONSENT_VERSION = '1.0';
const DEFAULT_SCOPE = 'capture,crypto';
const MASK = '<已脱敏>';

// 与「加解密方案」导出保持一致的敏感字段
const REDACT_KEYS = ['password', 'key', 'privateKey', 'signature', 'authTag'];
const SENSITIVE = new Set(REDACT_KEYS.map((key) => key.toLowerCase()));

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

// 授权文件：默认 %APPDATA%\safe-center\consent.json，可用 SAFECENTER_CONSENT_FILE 覆盖
function consentPath() {
  const override = process.env.SAFECENTER_CONSENT_FILE;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, CONSENT_DIR, CONSENT_NAME);
}

function emptyConsent() {
  return { accepted: false, acceptedAt: null, version: null, scope: '' };
}

// 读取授权记录；文件缺失、损坏或结构非法一律视为未授权
function getConsent() {
  let raw;
  try {
    raw = fs.readFileSync(consentPath(), 'utf8');
  } catch (e) {
    return emptyConsent();
  }
  let value;
  try {
    value = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
  } catch (e) {
    return emptyConsent();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyConsent();
  return {
    accepted: value.accepted === true,
    acceptedAt: typeof value.acceptedAt === 'string' && value.acceptedAt ? value.acceptedAt : null,
    version: typeof value.version === 'string' && value.version ? value.version : null,
    scope: typeof value.scope === 'string' ? value.scope : '',
  };
}

// 先写临时文件再改名；改名失败时兜底直接覆盖
function writeConsent(record) {
  const file = consentPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = `${JSON.stringify(record, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (ignored) {
      // 清理失败不影响主流程
    }
    fs.writeFileSync(file, text, 'utf8');
  }
}

// 授权范围归一化：支持字符串或数组，去空、去重、小写
function normalizeScope(scope) {
  const source = Array.isArray(scope) ? scope.join(',') : String(scope == null ? '' : scope);
  const tokens = source
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(tokens)].join(',');
}

function grantScope(consent) {
  return String(consent.scope || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * 记录授权同意。
 * @param {{version?: string, scope?: string|string[]}} options
 * @returns {{ok: boolean, record: object, error?: string}}
 */
function acceptConsent(options) {
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
    return { ok: false, error: '授权参数必须是对象', record: getConsent() };
  }
  const input = options || {};

  let version = CONSENT_VERSION;
  if (Object.prototype.hasOwnProperty.call(input, 'version')) {
    version = String(input.version == null ? '' : input.version).trim();
    if (!version) return { ok: false, error: '授权版本号不能为空', record: getConsent() };
  }

  const scope = normalizeScope(input.scope === undefined ? DEFAULT_SCOPE : input.scope);
  if (!scope) return { ok: false, error: '授权范围不能为空', record: getConsent() };

  const record = { accepted: true, acceptedAt: new Date().toISOString(), version, scope };
  try {
    writeConsent(record);
  } catch (e) {
    return { ok: false, error: `授权记录写入失败：${errorText(e)}`, record: getConsent() };
  }
  return { ok: true, record: { ...record } };
}

// 未授权、授权范围未覆盖该能力、或能力名未知时都按“需要授权”处理（fail-closed）
function requiresConsent(feature) {
  const name = String(feature == null ? '' : feature).trim().toLowerCase();
  const consent = getConsent();
  if (!consent.accepted) return true;
  if (!name) return true;
  return !grantScope(consent).includes(name);
}

// 中文授权说明；仅用于自有或已获授权的系统
function consentText() {
  return [
    '【安全卫士 · 抓包与加解密授权说明】',
    '',
    '本功能仅限在您自有的设备，或已取得书面授权的系统上使用。使用前请确认：',
    '1. 抓包分析仅用于排查本机或已授权网络中的故障，不得用于绕过认证、越权访问、窃听他人通信或爬取数据；',
    '2. 加解密分析仅用于核验自有业务的报文与算法，不得用于破解第三方加密内容；',
    '3. 抓包与方案内容可能包含口令、密钥、令牌等敏感信息，导出时默认脱敏，仅用于故障排查与安全评估；',
    '4. 授权记录（同意时间、说明版本、授权范围）仅保存在本机 %APPDATA%\\safe-center\\consent.json，不会上传；',
    '5. 可随时删除该文件撤回授权，撤回后相关功能会重新要求确认。',
    '',
    `授权范围：${DEFAULT_SCOPE}（抓包 capture、加解密 crypto）；说明版本：${CONSENT_VERSION}。`,
  ].join('\n');
}

// 记录原始长度：字符串取字符数，数组/缓冲区取元素数，其余取键数或文本长度
function fieldLength(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.length;
  if (value == null) return 0;
  if (typeof value === 'object') {
    if (Buffer.isBuffer(value)) return value.length;
    if (value instanceof Date) return value.toISOString().length;
    return Object.keys(value).length;
  }
  return String(value).length;
}

/**
 * 深拷贝并脱敏：命中 password/key/privateKey/signature/authTag 的字段替换为
 * '<已脱敏>'，同时写入 <字段>OriginalLength 与 redacted: true。
 * 不修改入参；循环引用安全。
 */
function redact(value, seen) {
  const visited = seen || new WeakMap();
  if (value === null || typeof value !== 'object') return value;
  if (visited.has(value)) return visited.get(value);
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Date) return new Date(value.getTime());

  if (Array.isArray(value)) {
    const out = [];
    visited.set(value, out);
    for (const item of value) out.push(redact(item, visited));
    return out;
  }

  const out = {};
  visited.set(value, out);
  let hit = false;
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE.has(key.toLowerCase())) {
      hit = true;
      out[key] = MASK;
      out[`${key}OriginalLength`] = fieldLength(item);
    } else {
      out[key] = redact(item, visited);
    }
  }
  if (hit) out.redacted = true;
  return out;
}

module.exports = {
  consentPath,
  getConsent,
  acceptConsent,
  requiresConsent,
  consentText,
  redact,
};
