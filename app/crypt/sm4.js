'use strict';

/**
 * 纯 JavaScript 实现的国密 SM4 分组密码（GB/T 32907-2016）。
 *
 * 该模块不依赖 node:crypto、OpenSSL 或任何第三方库。
 * 分组长度固定为 16 字节，密钥长度固定为 16 字节。
 */

const SBOX = new Uint8Array([
  0xd6, 0x90, 0xe9, 0xfe, 0xcc, 0xe1, 0x3d, 0xb7, 0x16, 0xb6, 0x14, 0xc2, 0x28, 0xfb, 0x2c, 0x05,
  0x2b, 0x67, 0x9a, 0x76, 0x2a, 0xbe, 0x04, 0xc3, 0xaa, 0x44, 0x13, 0x26, 0x49, 0x86, 0x06, 0x99,
  0x9c, 0x42, 0x50, 0xf4, 0x91, 0xef, 0x98, 0x7a, 0x33, 0x54, 0x0b, 0x43, 0xed, 0xcf, 0xac, 0x62,
  0xe4, 0xb3, 0x1c, 0xa9, 0xc9, 0x08, 0xe8, 0x95, 0x80, 0xdf, 0x94, 0xfa, 0x75, 0x8f, 0x3f, 0xa6,
  0x47, 0x07, 0xa7, 0xfc, 0xf3, 0x73, 0x17, 0xba, 0x83, 0x59, 0x3c, 0x19, 0xe6, 0x85, 0x4f, 0xa8,
  0x68, 0x6b, 0x81, 0xb2, 0x71, 0x64, 0xda, 0x8b, 0xf8, 0xeb, 0x0f, 0x4b, 0x70, 0x56, 0x9d, 0x35,
  0x1e, 0x24, 0x0e, 0x5e, 0x63, 0x58, 0xd1, 0xa2, 0x25, 0x22, 0x7c, 0x3b, 0x01, 0x21, 0x78, 0x87,
  0xd4, 0x00, 0x46, 0x57, 0x9f, 0xd3, 0x27, 0x52, 0x4c, 0x36, 0x02, 0xe7, 0xa0, 0xc4, 0xc8, 0x9e,
  0xea, 0xbf, 0x8a, 0xd2, 0x40, 0xc7, 0x38, 0xb5, 0xa3, 0xf7, 0xf2, 0xce, 0xf9, 0x61, 0x15, 0xa1,
  0xe0, 0xae, 0x5d, 0xa4, 0x9b, 0x34, 0x1a, 0x55, 0xad, 0x93, 0x32, 0x30, 0xf5, 0x8c, 0xb1, 0xe3,
  0x1d, 0xf6, 0xe2, 0x2e, 0x82, 0x66, 0xca, 0x60, 0xc0, 0x29, 0x23, 0xab, 0x0d, 0x53, 0x4e, 0x6f,
  0xd5, 0xdb, 0x37, 0x45, 0xde, 0xfd, 0x8e, 0x2f, 0x03, 0xff, 0x6a, 0x72, 0x6d, 0x6c, 0x5b, 0x51,
  0x8d, 0x1b, 0xaf, 0x92, 0xbb, 0xdd, 0xbc, 0x7f, 0x11, 0xd9, 0x5c, 0x41, 0x1f, 0x10, 0x5a, 0xd8,
  0x0a, 0xc1, 0x31, 0x88, 0xa5, 0xcd, 0x7b, 0xbd, 0x2d, 0x74, 0xd0, 0x12, 0xb8, 0xe5, 0xb4, 0xb0,
  0x89, 0x69, 0x97, 0x4a, 0x0c, 0x96, 0x77, 0x7e, 0x65, 0xb9, 0xf1, 0x09, 0xc5, 0x6e, 0xc6, 0x84,
  0x18, 0xf0, 0x7d, 0xec, 0x3a, 0xdc, 0x4d, 0x20, 0x79, 0xee, 0x5f, 0x3e, 0xd7, 0xcb, 0x39, 0x48
]);

const FK = new Uint32Array([
  0xa3b1bac6,
  0x56aa3350,
  0x677d9197,
  0xb27022dc
]);

// CK[i] 为 4 个字节：((4i + j) * 7) mod 256，j = 0..3。
const CK = new Uint32Array(32);
for (let i = 0; i < 32; i++) {
  CK[i] = (
    ((((4 * i) * 7) & 0xff) << 24) |
    ((((4 * i + 1) * 7) & 0xff) << 16) |
    ((((4 * i + 2) * 7) & 0xff) << 8) |
    (((4 * i + 3) * 7) & 0xff)
  ) >>> 0;
}

function rotl(value, bits) {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

// 非线性变换 tau：逐字节查 S 盒。
function tau(value) {
  return (
    (SBOX[value >>> 24] << 24) |
    (SBOX[(value >>> 16) & 0xff] << 16) |
    (SBOX[(value >>> 8) & 0xff] << 8) |
    SBOX[value & 0xff]
  ) >>> 0;
}

// 轮函数使用的线性变换 L。
function linearTransform(value) {
  return (
    value ^
    rotl(value, 2) ^
    rotl(value, 10) ^
    rotl(value, 18) ^
    rotl(value, 24)
  ) >>> 0;
}

// 密钥扩展使用的线性变换 L'。
function keyLinearTransform(value) {
  return (value ^ rotl(value, 13) ^ rotl(value, 23)) >>> 0;
}

function assertBufferOrUint8Array(value, name) {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError(`SM4: ${name} 必须是 Buffer 或 Uint8Array`);
  }
}

function assertFixedBytes(value, name, length) {
  assertBufferOrUint8Array(value, name);
  if (value.length !== length) {
    throw new Error(`SM4: ${name} 必须是 ${length} 字节`);
  }
  return Buffer.isBuffer(value)
    ? value
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function assertData(data) {
  assertBufferOrUint8Array(data, 'data');
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function resolvePadding(options) {
  if (options === undefined) {
    options = {};
  }
  if (options === null || typeof options !== 'object') {
    throw new TypeError('SM4: options 必须是对象');
  }

  const padding = options.padding === undefined ? 'pkcs7' : options.padding;
  if (padding !== 'pkcs7' && padding !== 'none') {
    throw new Error("SM4: padding 仅支持 'pkcs7' 或 'none'");
  }
  return padding;
}

function readWord(buffer, offset) {
  return (
    (buffer[offset] << 24) |
    (buffer[offset + 1] << 16) |
    (buffer[offset + 2] << 8) |
    buffer[offset + 3]
  ) >>> 0;
}

function writeWord(buffer, offset, word) {
  buffer[offset] = (word >>> 24) & 0xff;
  buffer[offset + 1] = (word >>> 16) & 0xff;
  buffer[offset + 2] = (word >>> 8) & 0xff;
  buffer[offset + 3] = word & 0xff;
}

/**
 * 由 16 字节密钥生成 32 个轮密钥。
 */
function expandKey(key) {
  const keyBytes = assertFixedBytes(key, 'key', 16);

  let k0 = (readWord(keyBytes, 0) ^ FK[0]) >>> 0;
  let k1 = (readWord(keyBytes, 4) ^ FK[1]) >>> 0;
  let k2 = (readWord(keyBytes, 8) ^ FK[2]) >>> 0;
  let k3 = (readWord(keyBytes, 12) ^ FK[3]) >>> 0;

  const roundKeys = new Uint32Array(32);
  for (let i = 0; i < 32; i++) {
    const mixed = (k1 ^ k2 ^ k3 ^ CK[i]) >>> 0;
    const next = (k0 ^ keyLinearTransform(tau(mixed))) >>> 0;
    roundKeys[i] = next;
    k0 = k1;
    k1 = k2;
    k2 = k3;
    k3 = next;
  }
  return roundKeys;
}

function reverseRoundKeys(roundKeys) {
  const reversed = new Uint32Array(32);
  for (let i = 0; i < 32; i++) {
    reversed[i] = roundKeys[31 - i];
  }
  return reversed;
}

/**
 * 执行 32 轮变换，将 4 个输入字加密/解密后写到 out[offset..offset+15]。
 * 解密时传入逆序的轮密钥即可。
 */
function cryptWords(roundKeys, x0, x1, x2, x3, out, offset) {
  for (let i = 0; i < 32; i++) {
    const mixed = (x1 ^ x2 ^ x3 ^ roundKeys[i]) >>> 0;
    const x4 = (x0 ^ linearTransform(tau(mixed))) >>> 0;
    x0 = x1;
    x1 = x2;
    x2 = x3;
    x3 = x4;
  }

  // 输出反序变换 R：X35 || X34 || X33 || X32。
  writeWord(out, offset, x3);
  writeWord(out, offset + 4, x2);
  writeWord(out, offset + 8, x1);
  writeWord(out, offset + 12, x0);
}

function padPKCS7(data) {
  const paddingLength = 16 - (data.length % 16);
  const padded = Buffer.allocUnsafe(data.length + paddingLength);
  data.copy(padded, 0);
  padded.fill(paddingLength, data.length);
  return padded;
}

function unpadPKCS7(data) {
  if (data.length === 0) {
    throw new Error('SM4: PKCS#7 填充无效');
  }

  const paddingLength = data[data.length - 1];
  if (paddingLength < 1 || paddingLength > 16 || paddingLength > data.length) {
    throw new Error('SM4: PKCS#7 填充无效');
  }

  for (let i = data.length - paddingLength; i < data.length; i++) {
    if (data[i] !== paddingLength) {
      throw new Error('SM4: PKCS#7 填充无效');
    }
  }

  return Buffer.from(data.subarray(0, data.length - paddingLength));
}

/**
 * 加密单个 16 字节分组。
 * @param {Buffer|Uint8Array} key 16 字节密钥
 * @param {Buffer|Uint8Array} block 16 字节明文分组
 * @returns {Buffer} 16 字节密文分组
 */
function encryptBlock(key, block) {
  const blockBytes = assertFixedBytes(block, 'block', 16);
  const roundKeys = expandKey(key);
  const out = Buffer.allocUnsafe(16);
  cryptWords(
    roundKeys,
    readWord(blockBytes, 0),
    readWord(blockBytes, 4),
    readWord(blockBytes, 8),
    readWord(blockBytes, 12),
    out,
    0
  );
  return out;
}

/**
 * 解密单个 16 字节分组。
 * @param {Buffer|Uint8Array} key 16 字节密钥
 * @param {Buffer|Uint8Array} block 16 字节密文分组
 * @returns {Buffer} 16 字节明文分组
 */
function decryptBlock(key, block) {
  const blockBytes = assertFixedBytes(block, 'block', 16);
  const roundKeys = reverseRoundKeys(expandKey(key));
  const out = Buffer.allocUnsafe(16);
  cryptWords(
    roundKeys,
    readWord(blockBytes, 0),
    readWord(blockBytes, 4),
    readWord(blockBytes, 8),
    readWord(blockBytes, 12),
    out,
    0
  );
  return out;
}

/**
 * CBC 模式加密。
 * @param {Buffer|Uint8Array} key 16 字节密钥
 * @param {Buffer|Uint8Array} iv 16 字节初始向量
 * @param {Buffer|Uint8Array} data 明文
 * @param {{padding?: 'pkcs7'|'none'}} [options]
 * @returns {Buffer}
 */
function encryptCBC(key, iv, data, options) {
  const ivBytes = assertFixedBytes(iv, 'iv', 16);
  const padding = resolvePadding(options);
  const input = assertData(data);

  if (padding === 'none' && input.length % 16 !== 0) {
    throw new Error("SM4: padding='none' 时 data 长度必须是 16 的倍数");
  }

  const plain = padding === 'pkcs7' ? padPKCS7(input) : input;
  const roundKeys = expandKey(key);
  const out = Buffer.allocUnsafe(plain.length);

  let previous0 = readWord(ivBytes, 0);
  let previous1 = readWord(ivBytes, 4);
  let previous2 = readWord(ivBytes, 8);
  let previous3 = readWord(ivBytes, 12);

  for (let offset = 0; offset < plain.length; offset += 16) {
    cryptWords(
      roundKeys,
      (readWord(plain, offset) ^ previous0) >>> 0,
      (readWord(plain, offset + 4) ^ previous1) >>> 0,
      (readWord(plain, offset + 8) ^ previous2) >>> 0,
      (readWord(plain, offset + 12) ^ previous3) >>> 0,
      out,
      offset
    );

    previous0 = readWord(out, offset);
    previous1 = readWord(out, offset + 4);
    previous2 = readWord(out, offset + 8);
    previous3 = readWord(out, offset + 12);
  }

  return out;
}

/**
 * CBC 模式解密。
 * @param {Buffer|Uint8Array} key 16 字节密钥
 * @param {Buffer|Uint8Array} iv 16 字节初始向量
 * @param {Buffer|Uint8Array} data 密文
 * @param {{padding?: 'pkcs7'|'none'}} [options]
 * @returns {Buffer}
 */
function decryptCBC(key, iv, data, options) {
  const ivBytes = assertFixedBytes(iv, 'iv', 16);
  const padding = resolvePadding(options);
  const input = assertData(data);

  if (input.length % 16 !== 0) {
    throw new Error('SM4: 密文长度必须是 16 的倍数');
  }

  const roundKeys = reverseRoundKeys(expandKey(key));
  const out = Buffer.allocUnsafe(input.length);

  let previous0 = readWord(ivBytes, 0);
  let previous1 = readWord(ivBytes, 4);
  let previous2 = readWord(ivBytes, 8);
  let previous3 = readWord(ivBytes, 12);

  for (let offset = 0; offset < input.length; offset += 16) {
    const cipher0 = readWord(input, offset);
    const cipher1 = readWord(input, offset + 4);
    const cipher2 = readWord(input, offset + 8);
    const cipher3 = readWord(input, offset + 12);

    cryptWords(roundKeys, cipher0, cipher1, cipher2, cipher3, out, offset);

    writeWord(out, offset, (readWord(out, offset) ^ previous0) >>> 0);
    writeWord(out, offset + 4, (readWord(out, offset + 4) ^ previous1) >>> 0);
    writeWord(out, offset + 8, (readWord(out, offset + 8) ^ previous2) >>> 0);
    writeWord(out, offset + 12, (readWord(out, offset + 12) ^ previous3) >>> 0);

    previous0 = cipher0;
    previous1 = cipher1;
    previous2 = cipher2;
    previous3 = cipher3;
  }

  return padding === 'pkcs7' ? unpadPKCS7(out) : out;
}

/**
 * ECB 模式加密。
 * @param {Buffer|Uint8Array} key 16 字节密钥
 * @param {Buffer|Uint8Array} data 明文
 * @param {{padding?: 'pkcs7'|'none'}} [options]
 * @returns {Buffer}
 */
function encryptECB(key, data, options) {
  const padding = resolvePadding(options);
  const input = assertData(data);

  if (padding === 'none' && input.length % 16 !== 0) {
    throw new Error("SM4: padding='none' 时 data 长度必须是 16 的倍数");
  }

  const plain = padding === 'pkcs7' ? padPKCS7(input) : input;
  const roundKeys = expandKey(key);
  const out = Buffer.allocUnsafe(plain.length);

  for (let offset = 0; offset < plain.length; offset += 16) {
    cryptWords(
      roundKeys,
      readWord(plain, offset),
      readWord(plain, offset + 4),
      readWord(plain, offset + 8),
      readWord(plain, offset + 12),
      out,
      offset
    );
  }

  return out;
}

/**
 * ECB 模式解密。
 * @param {Buffer|Uint8Array} key 16 字节密钥
 * @param {Buffer|Uint8Array} data 密文
 * @param {{padding?: 'pkcs7'|'none'}} [options]
 * @returns {Buffer}
 */
function decryptECB(key, data, options) {
  const padding = resolvePadding(options);
  const input = assertData(data);

  if (input.length % 16 !== 0) {
    throw new Error('SM4: 密文长度必须是 16 的倍数');
  }

  const roundKeys = reverseRoundKeys(expandKey(key));
  const out = Buffer.allocUnsafe(input.length);

  for (let offset = 0; offset < input.length; offset += 16) {
    cryptWords(
      roundKeys,
      readWord(input, offset),
      readWord(input, offset + 4),
      readWord(input, offset + 8),
      readWord(input, offset + 12),
      out,
      offset
    );
  }

  return padding === 'pkcs7' ? unpadPKCS7(out) : out;
}

module.exports = {
  encryptBlock,
  decryptBlock,
  encryptCBC,
  decryptCBC,
  encryptECB,
  decryptECB
};
