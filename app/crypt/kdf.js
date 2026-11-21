'use strict';

/**
 * 纯 Node.js 密钥派生模块（CommonJS，无第三方依赖）。
 *
 * 供 Electron 主进程通过 require 使用，实现两类口令派生：
 *  - OpenSSL / CryptoJS 兼容的 EVP_BytesToKey（MD5 / SHA-256）
 *  - PBKDF2（SHA-1 / SHA-256）
 */

const crypto = require('node:crypto');

/** EVP_BytesToKey 允许的摘要算法。 */
const EVP_DIGESTS = Object.freeze(['md5', 'sha256']);

/** derive() 在 PBKDF2 模式未显式提供 iterations 时采用的默认迭代次数。 */
const DEFAULT_PBKDF2_ITERATIONS = 100000;

/** Node/OpenSSL 允许的最大派生字节数（2^31 - 1）。 */
const MAX_KEY_MATERIAL_BYTES = 0x7fffffff;

/** derive() 支持的算法配置。 */
const ALGO_PROFILES = Object.freeze({
  'evp-md5': Object.freeze({ kind: 'evp', digest: 'md5' }),
  'evp-sha256': Object.freeze({ kind: 'evp', digest: 'sha256' }),
  'pbkdf2-sha256': Object.freeze({ kind: 'pbkdf2', digest: 'sha256' }),
  'pbkdf2-sha1': Object.freeze({ kind: 'pbkdf2', digest: 'sha1' }),
});

/**
 * 将口令转换为 Buffer：string 按 UTF-8 编码，Buffer 原样使用。
 * @param {string|Buffer} password
 * @returns {Buffer}
 */
function toPasswordBuffer(password) {
  if (typeof password === 'string') {
    return Buffer.from(password, 'utf8');
  }
  if (Buffer.isBuffer(password)) {
    return password;
  }
  throw new Error('password 必须是 string 或 Buffer');
}

/**
 * 校验 salt。
 * @param {unknown} salt
 * @returns {Buffer}
 */
function assertSalt(salt) {
  if (!Buffer.isBuffer(salt)) {
    throw new Error('salt 必须是 Buffer');
  }
  return salt;
}

/**
 * 校验长度参数为非负整数（keyLen 另要求为正整数）。
 * @param {unknown} value
 * @param {string} field
 * @param {number} min
 * @returns {number}
 */
function assertLength(value, field, min) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`${field} 必须是${min >= 1 ? '正' : '非负'}整数`);
  }
  return value;
}

/**
 * 校验 keyLen + ivLen 的合计长度。
 * @param {number} keyLen
 * @param {number} ivLen
 * @returns {number}
 */
function assertMaterialSize(keyLen, ivLen) {
  const total = keyLen + ivLen;
  if (!Number.isSafeInteger(total) || total <= 0 || total > MAX_KEY_MATERIAL_BYTES) {
    throw new Error(`keyLen 与 ivLen 之和必须是 1 到 ${MAX_KEY_MATERIAL_BYTES} 之间的整数`);
  }
  return total;
}

/**
 * 规范化并校验摘要算法名称。
 * @param {unknown} digest
 * @param {readonly string[]|null} allowed 传入白名单；null 表示允许 node:crypto 支持的全部算法
 * @returns {string} 小写算法名
 */
function normalizeDigest(digest, allowed) {
  if (typeof digest !== 'string' || digest.trim() === '') {
    throw new Error('digest 必须是非空字符串');
  }
  const name = digest.trim().toLowerCase();
  if (allowed && !allowed.includes(name)) {
    throw new Error(`不支持的 digest: "${digest}"，仅支持 ${allowed.join(' / ')}`);
  }
  try {
    crypto.createHash(name);
  } catch {
    throw new Error(`不支持的 digest: "${digest}"`);
  }
  return name;
}

/**
 * OpenSSL / CryptoJS 兼容的 EVP_BytesToKey 口令派生。
 *
 *   D_1 = Hash(password || salt)
 *   D_i = Hash(D_{i-1} || password || salt)   (i >= 2)
 *
 * 将 D_1 || D_2 || ... 依次拼接，截取前 keyLen 字节作为 key，
 * 紧接着的 ivLen 字节作为 iv（不足时继续追加哈希块）。
 *
 * @param {string|Buffer} password 口令
 * @param {Buffer} salt 盐值
 * @param {number} keyLen 密钥字节数（正整数）
 * @param {number} ivLen IV 字节数（非负整数，可为 0）
 * @param {'md5'|'sha256'} [digest='md5'] 摘要算法
 * @returns {{ key: Buffer, iv: Buffer }}
 */
function evpBytesToKey(password, salt, keyLen, ivLen, digest = 'md5') {
  const passwordBuf = toPasswordBuffer(password);
  const saltBuf = assertSalt(salt);
  const keyLength = assertLength(keyLen, 'keyLen', 1);
  const ivLength = assertLength(ivLen, 'ivLen', 0);
  const digestName = normalizeDigest(digest, EVP_DIGESTS);
  const materialLength = assertMaterialSize(keyLength, ivLength);

  const blocks = [];
  let previous = Buffer.alloc(0);
  let produced = 0;

  while (produced < materialLength) {
    previous = crypto
      .createHash(digestName)
      .update(previous)
      .update(passwordBuf)
      .update(saltBuf)
      .digest();
    blocks.push(previous);
    produced += previous.length;
  }

  // 只截取需要的前 materialLength 字节，再按 keyLen / ivLen 切分。
  const material = Buffer.concat(blocks, materialLength);
  return {
    key: Buffer.from(material.subarray(0, keyLength)),
    iv: Buffer.from(material.subarray(keyLength, keyLength + ivLength)),
  };
}

/**
 * PBKDF2 口令派生（基于 node:crypto.pbkdf2Sync）。
 *
 * @param {string|Buffer} password 口令
 * @param {Buffer} salt 盐值
 * @param {number} iterations 迭代次数（正整数）
 * @param {number} keyLen 输出密钥字节数（正整数）
 * @param {'sha1'|'sha256'|string} [digest='sha256'] 摘要算法
 * @returns {Buffer}
 */
function pbkdf2(password, salt, iterations, keyLen, digest = 'sha256') {
  const passwordBuf = toPasswordBuffer(password);
  const saltBuf = assertSalt(salt);
  const iterationCount = assertLength(iterations, 'iterations', 1);
  const keyLength = assertLength(keyLen, 'keyLen', 1);
  const digestName = normalizeDigest(digest, null);

  return crypto.pbkdf2Sync(passwordBuf, saltBuf, iterationCount, keyLength, digestName);
}

/**
 * 统一密钥派生入口。
 *
 * spec.algo 取值：
 *  - 'evp-md5'         EVP_BytesToKey + MD5
 *  - 'evp-sha256'      EVP_BytesToKey + SHA-256
 *  - 'pbkdf2-sha256'   PBKDF2 + SHA-256（iterations 缺省为 100000）
 *  - 'pbkdf2-sha1'     PBKDF2 + SHA-1（iterations 缺省为 100000）
 *
 * PBKDF2 模式没有与 EVP_BytesToKey 等价的 IV 链，这里约定一次性派生
 * keyLen + ivLen 字节：前 keyLen 字节为 key，其余 ivLen 字节为 iv。
 *
 * @param {{
 *   algo: 'evp-md5'|'evp-sha256'|'pbkdf2-sha256'|'pbkdf2-sha1',
 *   password: string|Buffer,
 *   salt: Buffer,
 *   iterations?: number,
 *   keyLen: number,
 *   ivLen: number,
 * }} spec
 * @returns {{ key: Buffer, iv: Buffer }}
 */
function derive(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('derive 需要一个配置对象');
  }

  const { algo } = spec;
  if (typeof algo !== 'string' || !Object.hasOwn(ALGO_PROFILES, algo)) {
    throw new Error(
      `不支持的 algo: "${String(algo)}"，仅支持 ${Object.keys(ALGO_PROFILES).join(' / ')}`,
    );
  }

  const profile = ALGO_PROFILES[algo];
  const keyLength = assertLength(spec.keyLen, 'spec.keyLen', 1);
  const ivLength = assertLength(spec.ivLen, 'spec.ivLen', 0);

  if (profile.kind === 'evp') {
    return evpBytesToKey(spec.password, spec.salt, keyLength, ivLength, profile.digest);
  }

  const iterations = spec.iterations === undefined ? DEFAULT_PBKDF2_ITERATIONS : spec.iterations;
  const iterationCount = assertLength(iterations, 'spec.iterations', 1);
  const materialLength = assertMaterialSize(keyLength, ivLength);
  const material = pbkdf2(
    spec.password,
    spec.salt,
    iterationCount,
    materialLength,
    profile.digest,
  );

  return {
    key: Buffer.from(material.subarray(0, keyLength)),
    iv: Buffer.from(material.subarray(keyLength)),
  };
}

module.exports = {
  evpBytesToKey,
  pbkdf2,
  derive,
};
