'use strict';

/**
 * RSA 辅助模块（CommonJS，仅依赖 Node.js 内置的 node:crypto）。
 *
 * 供 Electron 主进程完成：
 *   - 公钥加密 / 私钥解密（pkcs1 或 oaep）
 *   - 私钥签名 / 公钥验签
 *   - 检查 PEM 密钥类型与位数
 *
 * 密钥均为 PEM 字符串（Buffer 亦可），支持 PKCS#1、PKCS#8、SPKI 格式。
 */

const crypto = require('node:crypto');

const RSA_PADDINGS = Object.freeze({
  pkcs1: crypto.constants.RSA_PKCS1_PADDING,
  oaep: crypto.constants.RSA_PKCS1_OAEP_PADDING,
});

const DEFAULT_OAEP_HASH = 'sha256';
const DEFAULT_SIGN_HASH = 'sha256';

/**
 * 把待处理数据统一转换为 Buffer。
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} value
 * @param {string} label 出错提示中使用的名称
 * @returns {Buffer}
 */
function toBuffer(value, label) {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (typeof value === 'string') {
    return Buffer.from(value, 'utf8');
  }
  if (value instanceof ArrayBuffer) {
    return Buffer.from(value);
  }
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(`${label}必须是字符串、Buffer 或 TypedArray。`);
}

/**
 * 校验并规范化 PEM 输入。
 * @param {string|Buffer} pem
 * @returns {string|Buffer}
 */
function normalizePem(pem) {
  if (typeof pem === 'string') {
    if (pem.trim() === '') {
      throw new Error('RSA 密钥不能为空，请提供 PEM 格式的公钥或私钥字符串。');
    }
    return pem;
  }
  if (Buffer.isBuffer(pem)) {
    if (pem.length === 0) {
      throw new Error('RSA 密钥不能为空，请提供 PEM 格式的公钥或私钥。');
    }
    return pem;
  }
  if (ArrayBuffer.isView(pem) || pem instanceof ArrayBuffer) {
    const buffer = pem instanceof ArrayBuffer
      ? Buffer.from(pem)
      : Buffer.from(pem.buffer, pem.byteOffset, pem.byteLength);
    if (buffer.length === 0) {
      throw new Error('RSA 密钥不能为空，请提供 PEM 格式的公钥或私钥。');
    }
    return buffer;
  }
  throw new TypeError('RSA 密钥必须是 PEM 字符串或 Buffer。');
}

/**
 * 解析 PEM 密钥，判断它是公钥还是私钥。
 * 私钥优先：createPrivateKey 只接受私钥，失败后再尝试 createPublicKey。
 * @param {string|Buffer} pem
 * @returns {{ type: 'public'|'private', keyObject: crypto.KeyObject }}
 */
function parseKey(pem) {
  const material = normalizePem(pem);

  try {
    return { type: 'private', keyObject: crypto.createPrivateKey(material) };
  } catch {
    // 不是私钥，继续尝试按公钥解析。
  }

  try {
    return { type: 'public', keyObject: crypto.createPublicKey(material) };
  } catch (error) {
    throw new Error(
      '无法解析 RSA PEM 密钥：请确认密钥是有效的 PEM 格式（支持 PKCS#1、PKCS#8 与 SPKI）。',
      { cause: error },
    );
  }
}

/**
 * 确保密钥是 RSA 类型，并返回 KeyObject。
 * @param {{ type: string, keyObject: crypto.KeyObject }} parsed
 * @param {string} action 操作名称，用于错误提示
 * @returns {crypto.KeyObject}
 */
function assertRsa(parsed, action) {
  const keyType = parsed.keyObject.asymmetricKeyType;
  if (keyType !== 'rsa') {
    throw new Error(
      `${action}仅支持 RSA 密钥，当前密钥类型为 "${keyType || '未知'}"。`,
    );
  }
  return parsed.keyObject;
}

/**
 * 读取选项对象。
 * @param {object|undefined|null} options
 * @returns {object}
 */
function readOptions(options) {
  if (options === undefined || options === null) {
    return {};
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('RSA 选项参数必须是对象。');
  }
  return options;
}

/**
 * 校验填充模式，只接受 pkcs1 / oaep。
 * @param {unknown} padding
 * @returns {'pkcs1'|'oaep'}
 */
function normalizePadding(padding) {
  const value = padding === undefined ? 'pkcs1' : padding;
  if (typeof value !== 'string' || !Object.prototype.hasOwnProperty.call(RSA_PADDINGS, value)) {
    throw new Error(`不支持的 padding 值："${String(padding)}"，仅支持 "pkcs1" 或 "oaep"。`);
  }
  return value;
}

/**
 * 校验摘要算法名称。
 * @param {unknown} hash
 * @param {string} optionName
 * @param {string} fallback
 * @returns {string}
 */
function normalizeHash(hash, optionName, fallback) {
  const value = hash === undefined ? fallback : hash;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${optionName} 必须是非空的摘要算法名称，例如 "sha256"。`);
  }
  return value.trim();
}

/**
 * 把 node:crypto 的英文错误包装成带中文前缀的 Error，同时保留原始错误。
 * @param {string} prefix
 * @param {unknown} error
 * @returns {Error}
 */
function wrapCryptoError(prefix, error) {
  const detail = error && typeof error.message === 'string' ? error.message : String(error);
  return new Error(`${prefix}：${detail}`, { cause: error });
}

/**
 * 用公钥加密数据。
 * 也接受私钥 PEM（自动推导出对应公钥），方便调用方只保存一份私钥。
 *
 * @param {string|Buffer} pem 公钥或私钥 PEM
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} data 明文
 * @param {{ padding?: 'pkcs1'|'oaep', oaepHash?: string }} [options]
 * @returns {Buffer} 密文
 */
function publicEncrypt(pem, data, options) {
  const opts = readOptions(options);
  const paddingName = normalizePadding(opts.padding);
  const oaepHash = normalizeHash(opts.oaepHash, 'oaepHash', DEFAULT_OAEP_HASH);
  const parsed = parseKey(pem);
  assertRsa(parsed, '公钥加密');
  const publicKey = parsed.type === 'public'
    ? parsed.keyObject
    : crypto.createPublicKey(parsed.keyObject);
  const plaintext = toBuffer(data, '待加密数据');

  const encryptOptions = {
    key: publicKey,
    padding: RSA_PADDINGS[paddingName],
  };
  if (paddingName === 'oaep') {
    encryptOptions.oaepHash = oaepHash;
  }

  try {
    return crypto.publicEncrypt(encryptOptions, plaintext);
  } catch (error) {
    throw wrapCryptoError('RSA 公钥加密失败', error);
  }
}

/**
 * 用私钥解密数据。
 *
 * @param {string|Buffer} pem 私钥 PEM
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} data 密文
 * @param {{ padding?: 'pkcs1'|'oaep', oaepHash?: string }} [options]
 * @returns {Buffer} 明文
 */
function privateDecrypt(pem, data, options) {
  const opts = readOptions(options);
  const paddingName = normalizePadding(opts.padding);
  const oaepHash = normalizeHash(opts.oaepHash, 'oaepHash', DEFAULT_OAEP_HASH);
  const parsed = parseKey(pem);
  assertRsa(parsed, '私钥解密');
  if (parsed.type !== 'private') {
    throw new Error('RSA 私钥解密需要私钥（PRIVATE KEY / RSA PRIVATE KEY），当前提供的是公钥。');
  }
  const ciphertext = toBuffer(data, '待解密数据');

  const decryptOptions = {
    key: parsed.keyObject,
    padding: RSA_PADDINGS[paddingName],
  };
  if (paddingName === 'oaep') {
    decryptOptions.oaepHash = oaepHash;
  }

  try {
    return crypto.privateDecrypt(decryptOptions, ciphertext);
  } catch (error) {
    throw wrapCryptoError('RSA 私钥解密失败', error);
  }
}

/**
 * 用私钥对数据签名（RSA PKCS#1 v1.5）。
 *
 * @param {string|Buffer} pem 私钥 PEM
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} data 待签名数据
 * @param {{ hash?: string }} [options]
 * @returns {Buffer} 签名
 */
function sign(pem, data, options) {
  const opts = readOptions(options);
  const hashName = normalizeHash(opts.hash, 'hash', DEFAULT_SIGN_HASH);
  const parsed = parseKey(pem);
  assertRsa(parsed, 'RSA 签名');
  if (parsed.type !== 'private') {
    throw new Error('RSA 签名需要私钥（PRIVATE KEY / RSA PRIVATE KEY），当前提供的是公钥。');
  }
  const payload = toBuffer(data, '待签名数据');

  try {
    return crypto.sign(hashName, payload, parsed.keyObject);
  } catch (error) {
    throw wrapCryptoError('RSA 签名失败', error);
  }
}

/**
 * 用公钥验证签名（RSA PKCS#1 v1.5）。任何验证失败都返回 false。
 * 也接受私钥 PEM（自动推导出对应公钥）。
 *
 * @param {string|Buffer} pem 公钥或私钥 PEM
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} data 原始数据
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} signature 签名
 * @param {{ hash?: string }} [options]
 * @returns {boolean}
 */
function verify(pem, data, signature, options) {
  const opts = readOptions(options);
  const hashName = normalizeHash(opts.hash, 'hash', DEFAULT_SIGN_HASH);
  const parsed = parseKey(pem);
  assertRsa(parsed, 'RSA 验签');
  const publicKey = parsed.type === 'public'
    ? parsed.keyObject
    : crypto.createPublicKey(parsed.keyObject);
  const payload = toBuffer(data, '待验签数据');
  const signatureBuffer = toBuffer(signature, '签名');

  if (signatureBuffer.length === 0) {
    return false;
  }

  try {
    return crypto.verify(hashName, payload, publicKey, signatureBuffer) === true;
  } catch {
    return false;
  }
}

/**
 * 检查 PEM 密钥的归属与位数。
 *
 * @param {string|Buffer} pem 公钥或私钥 PEM
 * @returns {{ type: 'public'|'private', bits: number, modulusLength: number }}
 */
function inspectPublicKey(pem) {
  const parsed = parseKey(pem);
  assertRsa(parsed, 'inspectPublicKey');

  const details = parsed.keyObject.asymmetricKeyDetails || {};
  const modulusLength = Number.isInteger(details.modulusLength) ? details.modulusLength : 0;

  return {
    type: parsed.type,
    bits: modulusLength,
    modulusLength,
  };
}

module.exports = {
  publicEncrypt,
  privateDecrypt,
  sign,
  verify,
  inspectPublicKey,
};
