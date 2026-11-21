'use strict';

/**
 * 加密负载（payload）在 Node 侧的辅助函数。
 *
 * 用途：主进程 / 渲染进程之间传递 SM2/SM4 的密文、明文和签名时，
 * 统一做 base64 / hex 编码、4MB 上限截断、分块与展示截断。
 * 无第三方依赖，CommonJS。
 */

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 把支持的值转换成 Buffer（不复制已有 Buffer/Uint8Array 的底层内存）。
 * @param {Buffer|Uint8Array|ArrayBuffer|string} value
 * @returns {Buffer}
 */
function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  throw new TypeError('value 必须是 Buffer、Uint8Array、ArrayBuffer 或 string');
}

/**
 * 转 base64，并限制最多编码 maxBytes 个字节。
 * @param {Buffer|Uint8Array|ArrayBuffer|string} value
 * @param {{ maxBytes?: number }} [options]
 * @returns {{ b64: string, bytes: number, truncated: boolean }}
 *   bytes 为输入的总字节数（截断前），truncated 表示是否发生截断。
 */
function toBase64(value, options) {
  const opts = options || {};
  let maxBytes = opts.maxBytes;
  if (maxBytes === undefined || maxBytes === null) maxBytes = DEFAULT_MAX_BYTES;
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError('maxBytes 必须是非负有限数字');
  }
  maxBytes = Math.floor(maxBytes);

  const buf = toBuffer(value);
  const bytes = buf.length;
  const truncated = bytes > maxBytes;
  const body = truncated ? buf.subarray(0, maxBytes) : buf;
  return { b64: body.toString('base64'), bytes, truncated };
}

/**
 * 转小写 hex（不截断）。
 * @param {Buffer|Uint8Array|ArrayBuffer|string} value
 * @returns {string}
 */
function toHex(value) {
  return toBuffer(value).toString('hex');
}

/**
 * 把 base64 文本切成若干块，便于分多次 IPC 传输。
 * @param {string} b64
 * @param {number} [chunkSize=524288] 每块的最大字符数
 * @returns {string[]}
 */
function splitChunks(b64, chunkSize) {
  if (typeof b64 !== 'string') throw new TypeError('b64 必须是字符串');
  let size = chunkSize;
  if (size === undefined || size === null) size = 512 * 1024;
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 1) {
    throw new RangeError('chunkSize 必须是正整数');
  }
  size = Math.floor(size);

  const parts = [];
  for (let i = 0; i < b64.length; i += size) {
    parts.push(b64.slice(i, i + size));
  }
  return parts;
}

/**
 * 把 splitChunks 的结果拼回完整 base64。
 * @param {string[]} parts
 * @returns {string}
 */
function joinChunks(parts) {
  if (!Array.isArray(parts)) throw new TypeError('parts 必须是字符串数组');
  for (let i = 0; i < parts.length; i++) {
    if (typeof parts[i] !== 'string') throw new TypeError('parts 必须是字符串数组');
  }
  return parts.join('');
}

/**
 * 展示用截断：超过 max 个字符时截断并追加 …。
 * @param {*} text
 * @param {number} [max=200]
 * @returns {string}
 */
function display(text, max) {
  let limit = max;
  if (limit === undefined || limit === null) limit = 200;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) {
    throw new RangeError('max 必须是非负有限数字');
  }
  limit = Math.floor(limit);

  const s = text == null ? '' : String(text);
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

/**
 * 粗略判断字符串是否像 base64（标准字母表，允许缺失或 0-2 个尾部 =）。
 * 只用于启发式判断，不作为严格解码校验。
 * @param {*} s
 * @returns {boolean}
 */
function isProbablyBase64(s) {
  if (typeof s !== 'string') return false;
  const t = s.trim();
  if (t.length < 4) return false;
  // 长度 mod 4 === 1 在 base64 中不可能出现。
  if (t.length % 4 === 1) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(t)) return false;
  // 有填充时长度必须是 4 的倍数。
  if (t.indexOf('=') !== -1 && t.length % 4 !== 0) return false;
  return true;
}

module.exports = {
  toBase64,
  toHex,
  splitChunks,
  joinChunks,
  display,
  isProbablyBase64
};
