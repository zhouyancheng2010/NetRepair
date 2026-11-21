'use strict';

/**
 * CryptoJS / OpenSSL 口令加密格式（"Salted__" 头）解析与参数还原工具。
 *
 * CryptoJS 在口令模式下（CryptoJS.AES.encrypt(msg, 'passphrase')）输出
 * OpenSSL 兼容格式：
 *
 *   "Salted__"（8 字节 ASCII） + salt（8 字节） + ciphertext
 *
 * key / iv 由 EVP_BytesToKey(MD5, salt, 1 轮) 派生。本模块只负责识别该格式、
 * 拆出 salt 与纯密文，并把参数还原成加解密工作台可直接使用的步骤对象；
 * 派生逻辑复用同目录的 kdf.js（CommonJS，无第三方依赖）。
 */

const crypto = require('node:crypto');

const kdf = require('./kdf.js');

/** OpenSSL 盐化密文的固定 8 字节魔数。 */
const OPENSSL_MAGIC = Buffer.from('Salted__', 'ascii');

/** salt 固定长度（字节）。 */
const SALT_LEN = 8;

/** AES 允许的密钥长度（字节）。 */
const AES_KEY_LENGTHS = Object.freeze([16, 24, 32]);

/** 标准 base64 字符集 + 末尾至多两个填充符。 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * 校验 AES 密钥长度。
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
function assertAesKeyLen(value, field) {
  if (!AES_KEY_LENGTHS.includes(value)) {
    throw new Error(`${field} 必须是 16 / 24 / 32 之一（AES 密钥字节数）`);
  }
  return value;
}

/**
 * 校验 IV 长度（非负整数）。
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
function assertIvLen(value, field) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} 必须是非负整数`);
  }
  return value;
}

/**
 * 将 base64 文本解码为 Buffer，并做严格合法性校验。
 *
 * 允许首尾及内部空白（方便粘贴带换行的密文），但不接受 base64 字符集之外的
 * 字符；长度模 4 余 1 的字符串无法解码，同样视为非法。
 *
 * @param {string} text
 * @returns {Buffer}
 */
function decodeBase64Text(text) {
  const compact = text.replace(/\s+/g, '');
  if (compact === '') {
    throw new Error('密文不能为空');
  }
  if (!BASE64_PATTERN.test(compact) || compact.length % 4 === 1) {
    throw new Error('密文不是合法的 base64 字符串');
  }

  // 兼容省略末尾 "=" 的 base64；补齐后再交给 Buffer 解码。
  const padded = compact + '='.repeat((4 - (compact.length % 4)) % 4);
  const decoded = Buffer.from(padded, 'base64');
  if (decoded.length === 0) {
    throw new Error('密文不能为空');
  }
  return decoded;
}

/**
 * 判断是否为 CryptoJS WordArray（形如 { words: number[], sigBytes: number }）。
 *
 * 只做结构判定，因此跨执行环境（例如来自 preload）的 WordArray 也能识别；
 * words 中的元素允许是 CryptoJS 使用的有符号 32 位整数。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isCryptoJsWordArray(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const { words, sigBytes } = value;
  if (!Array.isArray(words)) {
    return false;
  }
  if (typeof sigBytes !== 'number' || !Number.isSafeInteger(sigBytes) || sigBytes < 0) {
    return false;
  }
  return sigBytes <= words.length * 4;
}

/**
 * 解析 CryptoJS / OpenSSL 口令格式密文。
 *
 * - 输入为 base64 字符串时按标准 base64 解码（允许空白）；
 * - 输入为 Buffer 时直接按字节解析；
 * - 识别 "Salted__" 前缀后，紧随的 8 字节为 salt，其余全部为纯密文；
 * - 没有该前缀时视为非盐化数据，salt 为 null，ciphertext 为原数据。
 *
 * @param {string|Buffer} input base64 字符串或原始字节
 * @returns {{ salted: boolean, salt: Buffer|null, ciphertext: Buffer }}
 */
function parseOpenSslCiphertext(input) {
  let data;

  if (Buffer.isBuffer(input)) {
    if (input.length === 0) {
      throw new Error('密文不能为空');
    }
    data = input;
  } else if (typeof input === 'string') {
    data = decodeBase64Text(input);
  } else {
    throw new Error('密文必须是 base64 字符串或 Buffer');
  }

  if (data.length >= OPENSSL_MAGIC.length && data.subarray(0, OPENSSL_MAGIC.length).equals(OPENSSL_MAGIC)) {
    if (data.length < OPENSSL_MAGIC.length + SALT_LEN) {
      throw new Error('OpenSSL 密文头不完整：Salted__ 之后缺少 8 字节 salt');
    }
    return {
      salted: true,
      salt: Buffer.from(data.subarray(OPENSSL_MAGIC.length, OPENSSL_MAGIC.length + SALT_LEN)),
      ciphertext: Buffer.from(data.subarray(OPENSSL_MAGIC.length + SALT_LEN)),
    };
  }

  return {
    salted: false,
    salt: null,
    ciphertext: Buffer.from(data),
  };
}

/**
 * 判断上层传入的是口令还是已解码的直接 key。
 *
 * @param {string|{words: number[], sigBytes: number}} keyArg
 * @returns {boolean} string（口令）→ true；CryptoJS WordArray（直接 key）→ false
 */
function isPassphrase(keyArg) {
  if (typeof keyArg === 'string') {
    return true;
  }
  if (isCryptoJsWordArray(keyArg)) {
    return false;
  }
  throw new Error('keyArg 必须是字符串（口令）或 CryptoJS WordArray（直接 key）');
}

/**
 * 从 CryptoJS / OpenSSL 口令密文还原加解密工作台步骤。
 *
 * 返回的 step 可直接放进流水线：salt 以 hex 形式随步骤下发，
 * ciphertextB64 则是去掉 "Salted__"+salt 头之后的纯密文 base64，
 * 作为工作台的输入。key/iv 由流水线按 evp-md5 与 salt 现场派生。
 *
 * @param {{
 *   passphrase: string,
 *   ciphertextB64: string|Buffer,
 *   mode?: 'cbc'|'ecb'|string,
 *   keyLen?: number,
 *   ivLen?: number,
 * }} options
 * @returns {{
 *   step: {
 *     type: 'aes',
 *     dir: 'decrypt',
 *     mode: string,
 *     keySource: 'kdf',
 *     kdfAlgo: 'evp-md5',
 *     password: string,
 *     salt: string,
 *     saltEnc: 'hex',
 *     padding: 'auto',
 *   },
 *   ciphertextB64: string,
 *   saltHex: string,
 * }}
 */
function buildKdfStep(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('buildKdfStep 需要一个配置对象');
  }

  const {
    passphrase,
    ciphertextB64,
    mode = 'cbc',
    keyLen = 32,
    ivLen = 16,
  } = options;

  if (typeof passphrase !== 'string') {
    throw new Error('passphrase 必须是字符串口令');
  }
  if (typeof mode !== 'string' || mode.trim() === '') {
    throw new Error('mode 必须是非空字符串');
  }
  assertAesKeyLen(keyLen, 'keyLen');
  assertIvLen(ivLen, 'ivLen');

  const parsed = parseOpenSslCiphertext(ciphertextB64);
  if (!parsed.salted || !parsed.salt) {
    throw new Error('密文没有 OpenSSL Salted__ 头：不是 CryptoJS 口令模式，或缺少 salt');
  }

  const saltHex = parsed.salt.toString('hex');

  return {
    step: {
      type: 'aes',
      dir: 'decrypt',
      mode: mode.trim().toLowerCase(),
      keySource: 'kdf',
      kdfAlgo: 'evp-md5',
      password: passphrase,
      salt: saltHex,
      saltEnc: 'hex',
      padding: 'auto',
    },
    ciphertextB64: parsed.ciphertext.toString('base64'),
    saltHex,
  };
}

/**
 * 用与流水线相同的参数做一次解密自检：EVP_BytesToKey(MD5) 派生 key/iv，
 * 再用 node:crypto 的 aes-*-cbc / aes-*-ecb 解密并与 plaintext 比较。
 *
 * 结构性问题（参数类型错误、无 Salted 头、块长度非法等）抛出中文 Error；
 * 解密失败（例如口令错误、填充不合法）或明文不一致时返回 false。
 *
 * @param {{
 *   passphrase: string,
 *   ciphertextB64: string|Buffer,
 *   plaintext: string|Buffer,
 *   mode?: 'cbc'|'ecb',
 *   keyLen?: number,
 *   ivLen?: number,
 * }} options
 * @returns {boolean}
 */
function roundTripCheck(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('roundTripCheck 需要一个配置对象');
  }

  const {
    passphrase,
    ciphertextB64,
    plaintext,
    mode = 'cbc',
    keyLen = 32,
    ivLen = 16,
  } = options;

  if (typeof passphrase !== 'string') {
    throw new Error('passphrase 必须是字符串口令');
  }
  if (typeof mode !== 'string' || mode.trim() === '') {
    throw new Error('mode 必须是非空字符串');
  }

  const normalizedMode = mode.trim().toLowerCase();
  if (normalizedMode !== 'cbc' && normalizedMode !== 'ecb') {
    throw new Error('roundTripCheck 的 mode 仅支持 cbc / ecb');
  }
  assertAesKeyLen(keyLen, 'keyLen');
  assertIvLen(ivLen, 'ivLen');
  if (normalizedMode === 'cbc' && ivLen !== 16) {
    throw new Error('CBC 模式的 ivLen 必须是 16');
  }

  let expected;
  if (typeof plaintext === 'string') {
    expected = Buffer.from(plaintext, 'utf8');
  } else if (Buffer.isBuffer(plaintext)) {
    expected = plaintext;
  } else {
    throw new Error('plaintext 必须是字符串或 Buffer');
  }

  const parsed = parseOpenSslCiphertext(ciphertextB64);
  if (!parsed.salted || !parsed.salt) {
    throw new Error('密文没有 OpenSSL Salted__ 头：不是 CryptoJS 口令模式，或缺少 salt');
  }

  // ECB 不使用 IV，派生时按 CryptoJS 的 ivSize=0 处理；key 仍取前 keyLen 字节。
  const effectiveIvLen = normalizedMode === 'ecb' ? 0 : ivLen;
  const { key, iv } = kdf.evpBytesToKey(passphrase, parsed.salt, keyLen, effectiveIvLen, 'md5');
  const name = `aes-${keyLen * 8}-${normalizedMode}`;

  try {
    const decipher = crypto.createDecipheriv(name, key, normalizedMode === 'ecb' ? null : iv);
    const decrypted = Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
    return decrypted.equals(expected);
  } catch {
    return false;
  }
}

module.exports = {
  parseOpenSslCiphertext,
  isPassphrase,
  buildKdfStep,
  roundTripCheck,
};
