'use strict';

/**
 * 纯 JavaScript 实现的国密 SM2 椭圆曲线签名/验签与 SM3 杂凑算法。
 *
 * - SM3：GM/T 0003.1-2012、GB/T 32905-2016
 * - SM2 数字签名：GM/T 0003.2-2012、GB/T 32918.2-2016
 *
 * 该模块不依赖任何第三方库，也不使用 node:crypto 的 SM2 能力；
 * 仅用 node:crypto 的 randomBytes 生成签名所需的随机数 k。
 */

const { randomBytes } = require('node:crypto');

const DEFAULT_USER_ID = '1234567812345678';

/* ------------------------------------------------------------------ *
 * SM3 杂凑算法
 * ------------------------------------------------------------------ */

const SM3_IV = new Uint32Array([
  0x7380166f,
  0x4914b2b9,
  0x172442d7,
  0xda8a0600,
  0xa96f30bc,
  0x163138aa,
  0xe38dee4d,
  0xb0fb0e4e
]);

function rotl32(value, bits) {
  const shift = bits & 31;
  if (shift === 0) {
    return value >>> 0;
  }
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

// 置换函数 P0(X) = X ^ (X <<< 9) ^ (X <<< 17)
function p0(value) {
  return (value ^ rotl32(value, 9) ^ rotl32(value, 17)) >>> 0;
}

// 置换函数 P1(X) = X ^ (X <<< 15) ^ (X <<< 23)
function p1(value) {
  return (value ^ rotl32(value, 15) ^ rotl32(value, 23)) >>> 0;
}

// 布尔函数 FF_j：j <= 15 时为 X ^ Y ^ Z，否则为 (X & Y) | (X & Z) | (Y & Z)
function ff(x, y, z, j) {
  return j < 16 ? (x ^ y ^ z) >>> 0 : ((x & y) | (x & z) | (y & z)) >>> 0;
}

// 布尔函数 GG_j：j <= 15 时为 X ^ Y ^ Z，否则为 (X & Y) | (~X & Z)
function gg(x, y, z, j) {
  return j < 16 ? (x ^ y ^ z) >>> 0 : ((x & y) | (~x & z)) >>> 0;
}

/**
 * 把 string / Buffer / Uint8Array 统一为字节序列。
 * 字符串按 UTF-8 编码；返回的 Buffer 不会被调用方看到，可安全复用。
 *
 * @param {string|Buffer|Uint8Array} data
 * @param {string} name 参数名，用于错误提示
 * @returns {Buffer}
 */
function toBytes(data, name) {
  if (typeof data === 'string') {
    return Buffer.from(data, 'utf8');
  }
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (data instanceof Uint8Array) {
    return Buffer.from(data);
  }
  throw new Error(`${name} 必须是 string、Buffer 或 Uint8Array`);
}

/**
 * 计算 SM3 杂凑值（GB/T 32905-2016）。
 *
 * @param {string|Buffer|Uint8Array} data 待杂凑数据，字符串按 UTF-8 处理
 * @returns {Buffer} 32 字节杂凑值
 */
function sm3(data) {
  const message = toBytes(data, 'data');
  const bitLength = BigInt(message.length) * 8n;

  // 填充：追加 0x80，补 0 至 mod 64 == 56，最后追加 64 位大端比特长度。
  const remainder = message.length % 64;
  const paddingLength = remainder < 56 ? 56 - remainder : 120 - remainder;
  const padded = Buffer.alloc(message.length + paddingLength + 8);
  message.copy(padded);
  padded[message.length] = 0x80;
  padded.writeBigUInt64BE(bitLength, padded.length - 8);

  const state = Uint32Array.from(SM3_IV);
  const w = new Uint32Array(68);
  const w1 = new Uint32Array(64);
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  let e = 0;
  let f = 0;
  let g = 0;
  let h = 0;

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = padded.readUInt32BE(offset + i * 4);
    }
    for (let j = 16; j < 68; j++) {
      w[j] = (
        p1((w[j - 16] ^ w[j - 9] ^ rotl32(w[j - 3], 15)) >>> 0) ^
        rotl32(w[j - 13], 7) ^
        w[j - 6]
      ) >>> 0;
    }
    for (let j = 0; j < 64; j++) {
      w1[j] = (w[j] ^ w[j + 4]) >>> 0;
    }

    a = state[0];
    b = state[1];
    c = state[2];
    d = state[3];
    e = state[4];
    f = state[5];
    g = state[6];
    h = state[7];

    for (let j = 0; j < 64; j++) {
      const t = j < 16 ? 0x79cc4519 : 0x7a879d8a;
      const a12 = rotl32(a, 12);
      const ss1 = rotl32((a12 + e + rotl32(t, j)) >>> 0, 7);
      const ss2 = (ss1 ^ a12) >>> 0;
      const tt1 = (ff(a, b, c, j) + d + ss2 + w1[j]) >>> 0;
      const tt2 = (gg(e, f, g, j) + h + ss1 + w[j]) >>> 0;

      d = c;
      c = rotl32(b, 9);
      b = a;
      a = tt1;
      h = g;
      g = rotl32(f, 19);
      f = e;
      e = p0(tt2);
    }

    state[0] ^= a;
    state[1] ^= b;
    state[2] ^= c;
    state[3] ^= d;
    state[4] ^= e;
    state[5] ^= f;
    state[6] ^= g;
    state[7] ^= h;
  }

  const digest = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) {
    digest.writeUInt32BE(state[i], i * 4);
  }
  return digest;
}

/* ------------------------------------------------------------------ *
 * sm2p256v1 曲线参数（GM/T 0003.5-2012）
 * ------------------------------------------------------------------ */

const P = BigInt('0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF00000000FFFFFFFFFFFFFFFF');
const A = BigInt('0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF00000000FFFFFFFFFFFFFFFC');
const B = BigInt('0x28E9FA9E9D9F5E344D5A9E4BCF6509A7F39789F515AB8F92DDBCBD414D940E93');
const N = BigInt('0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFF7203DF6B21C6052B53BBF40939D54123');
const GX = BigInt('0x32C4AE2C1F1981195F9904466A39C9948FE30BBFF2660BE1715A4589334C74C7');
const GY = BigInt('0xBC3736A2F4F6779C59BDCEE36B692153D0A9877CC62A474002DF32E52139F0A0');

const ZERO = 0n;
const ONE = 1n;
const TWO = 2n;
const THREE = 3n;
const EIGHT = 8n;

const G = { x: GX, y: GY };

/** 取模，结果始终落在 [0, m) */
function mod(value, m = P) {
  const result = value % m;
  return result < ZERO ? result + m : result;
}

/** 扩展欧几里得算法求模逆 */
function modInverse(value, m) {
  let oldR = mod(value, m);
  let r = m;
  let oldS = ONE;
  let s = ZERO;

  while (r !== ZERO) {
    const q = oldR / r;
    const nextR = oldR - q * r;
    oldR = r;
    r = nextR;
    const nextS = oldS - q * s;
    oldS = s;
    s = nextS;
  }

  if (oldR !== ONE) {
    throw new Error('模逆不存在：输入与模数不互素');
  }
  return mod(oldS, m);
}

/**
 * 判断点是否在曲线上（含坐标范围检查）。
 * 无穷远点不在此函数的表达范围内，由调用方以 null 表示。
 */
function isOnCurve(x, y) {
  if (x < ZERO || x >= P || y < ZERO || y >= P) {
    return false;
  }
  const left = mod(y * y);
  const right = mod(x * x * x + A * x + B);
  return left === right;
}

/* ---------------------- Jacobian 坐标点运算 ---------------------- */
// 雅可比仿射等价关系：(X : Y : Z) 对应仿射点 (X/Z^2, Y/Z^3)，Z == 0 表示无穷远点。
// 所有中间量都保持在 [0, P) 内，保证 BigInt 运算规模可控。

function jDouble(point) {
  if (!point) {
    return null;
  }
  const [x, y, z] = point;
  if (z === ZERO || y === ZERO) {
    return null;
  }

  const xx = mod(x * x);
  const yy = mod(y * y);
  const yyyy = mod(yy * yy);
  const zz = mod(z * z);

  // S = 4 * X * Y^2
  const xPlusYy = mod(x + yy);
  const s = mod(TWO * (mod(xPlusYy * xPlusYy) - xx - yyyy));
  // M = 3 * X^2 + a * Z^4
  const m = mod(THREE * xx + A * mod(zz * zz));
  const t = mod(m * m - TWO * s);

  const yPlusZ = mod(y + z);
  return [
    t,
    mod(m * (s - t) - EIGHT * yyyy),
    mod(yPlusZ * yPlusZ - yy - zz)
  ];
}

function jAdd(left, right) {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }

  const [x1, y1, z1] = left;
  const [x2, y2, z2] = right;

  const z1z1 = mod(z1 * z1);
  const z2z2 = mod(z2 * z2);
  const u1 = mod(x1 * z2z2);
  const u2 = mod(x2 * z1z1);
  const s1 = mod(y1 * z2 * z2z2);
  const s2 = mod(y2 * z1 * z1z1);
  const h = mod(u2 - u1);
  const r = mod(s2 - s1);

  if (h === ZERO) {
    if (r === ZERO) {
      return jDouble(left);
    }
    return null;
  }

  const hh = mod(h * h);
  const hhh = mod(h * hh);
  const v = mod(u1 * hh);
  const x3 = mod(r * r - hhh - TWO * v);

  return [
    x3,
    mod(r * (v - x3) - s1 * hhh),
    mod(z1 * z2 * h)
  ];
}

/** 标量乘法 k * point，返回 Jacobian 坐标；k <= 0 或 point 为空时返回 null。 */
function jMultiply(k, point) {
  if (!point || k <= ZERO) {
    return null;
  }

  let result = null;
  let addend = [point.x, point.y, ONE];
  let scalar = k;

  while (scalar > ZERO) {
    if (scalar & ONE) {
      result = jAdd(result, addend);
    }
    scalar >>= ONE;
    if (scalar > ZERO) {
      addend = jDouble(addend);
    }
  }
  return result;
}

/** Jacobian -> 仿射坐标；无穷远点返回 null。 */
function jToAffine(point) {
  if (!point || point[2] === ZERO) {
    return null;
  }
  const zInv = modInverse(point[2], P);
  const zInv2 = mod(zInv * zInv);
  return {
    x: mod(point[0] * zInv2),
    y: mod(point[1] * zInv2 * zInv)
  };
}

function bigToHex32(value) {
  return value.toString(16).padStart(64, '0');
}

function bigToBuffer32(value) {
  return Buffer.from(bigToHex32(value), 'hex');
}

/* ------------------------------------------------------------------ *
 * 参数解析
 * ------------------------------------------------------------------ */

function parsePrivateKey(privateKeyHex) {
  if (typeof privateKeyHex !== 'string') {
    throw new Error('私钥必须是十六进制字符串');
  }
  const hex = privateKeyHex.trim();
  if (!/^[0-9a-fA-F]{1,64}$/.test(hex)) {
    throw new Error('私钥必须是 1~64 位十六进制字符串');
  }
  const d = BigInt(`0x${hex.padStart(64, '0')}`);
  if (d === ZERO || d >= N) {
    throw new Error('私钥必须满足 1 <= d <= n-1');
  }
  return d;
}

/**
 * 解析公钥，支持：
 * - 128 位十六进制字符串（X || Y），或 130 位带 04 前缀的十六进制字符串
 * - 64 字节 Buffer / Uint8Array（或 65 字节带 04 前缀）
 * - { x, y } 对象，x/y 为十六进制字符串
 *
 * 格式错误抛出中文 Error；点不在曲线上返回 null。
 */
function parsePublicKey(input) {
  let xHex;
  let yHex;

  if (typeof input === 'string') {
    const text = input.trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]+$/.test(text)) {
      throw new Error('公钥必须是十六进制字符串');
    }
    let hex = text;
    if (hex.length === 130 && hex.slice(0, 2).toLowerCase() === '04') {
      hex = hex.slice(2);
    }
    if (hex.length !== 128) {
      throw new Error('公钥长度必须是 64 字节（128 位十六进制，可带 04 前缀）');
    }
    xHex = hex.slice(0, 64);
    yHex = hex.slice(64);
  } else if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const bytes = Buffer.from(input);
    let body = bytes;
    if (bytes.length === 65 && bytes[0] === 0x04) {
      body = bytes.subarray(1);
    }
    if (body.length !== 64) {
      throw new Error('公钥长度必须是 64 字节（或 65 字节带 04 前缀）');
    }
    xHex = body.subarray(0, 32).toString('hex');
    yHex = body.subarray(32, 64).toString('hex');
  } else if (input && typeof input === 'object') {
    const { x, y } = input;
    if (typeof x !== 'string' || typeof y !== 'string') {
      throw new Error('公钥对象必须包含十六进制字符串 x 与 y');
    }
    if (!/^[0-9a-fA-F]{1,64}$/.test(x) || !/^[0-9a-fA-F]{1,64}$/.test(y)) {
      throw new Error('公钥坐标必须是 1~64 位十六进制字符串');
    }
    xHex = x.padStart(64, '0');
    yHex = y.padStart(64, '0');
  } else {
    throw new Error('公钥必须是十六进制字符串、64 字节 Buffer 或 { x, y } 对象');
  }

  const x = BigInt(`0x${xHex}`);
  const y = BigInt(`0x${yHex}`);
  if (!isOnCurve(x, y)) {
    return null;
  }
  return { x, y };
}

/**
 * 解析签名，支持 64 字节 Buffer/Uint8Array、128 位十六进制字符串、Base64 字符串。
 * 无法解析或长度不是 64 字节时返回 null（由调用方按验签失败处理）。
 */
function parseSignature(signature) {
  let bytes = null;

  if (Buffer.isBuffer(signature) || signature instanceof Uint8Array) {
    bytes = Buffer.from(signature);
  } else if (typeof signature === 'string') {
    const text = signature.trim();
    if (/^[0-9a-fA-F]{128}$/.test(text)) {
      bytes = Buffer.from(text, 'hex');
    } else if (text.length > 0) {
      const decoded = Buffer.from(text, 'base64');
      if (decoded.length === 64) {
        bytes = decoded;
      }
    }
  }

  if (!bytes || bytes.length !== 64) {
    return null;
  }
  return {
    r: BigInt(`0x${bytes.subarray(0, 32).toString('hex')}`),
    s: BigInt(`0x${bytes.subarray(32, 64).toString('hex')}`)
  };
}

function parseUserId(userId) {
  const idBytes = toBytes(userId, 'userId');
  if (idBytes.length > 8191) {
    throw new Error('userId 长度不能超过 8191 字节');
  }
  return idBytes;
}

/* ------------------------------------------------------------------ *
 * SM2 签名 / 验签
 * ------------------------------------------------------------------ */

/** 计算 ZA = SM3(ENTL || ID || a || b || Gx || Gy || Px || Py) */
function computeZA(idBytes, publicKey) {
  const entl = Buffer.alloc(2);
  entl.writeUInt16BE(idBytes.length * 8, 0);

  return sm3(Buffer.concat([
    entl,
    idBytes,
    bigToBuffer32(A),
    bigToBuffer32(B),
    bigToBuffer32(GX),
    bigToBuffer32(GY),
    bigToBuffer32(publicKey.x),
    bigToBuffer32(publicKey.y)
  ]));
}

function hashToBigInt(digest) {
  return BigInt(`0x${digest.toString('hex')}`);
}

function randomScalar() {
  for (;;) {
    const candidate = BigInt(`0x${randomBytes(32).toString('hex')}`);
    if (candidate > ZERO && candidate < N) {
      return candidate;
    }
  }
}

/**
 * 计算 SM2 公钥。
 *
 * @param {string} privateKeyHex 私钥（十六进制）
 * @returns {{x: string, y: string}} 64+64 位小写十六进制坐标
 */
function getPublicKey(privateKeyHex) {
  const d = parsePrivateKey(privateKeyHex);
  const point = jToAffine(jMultiply(d, G));
  if (!point) {
    throw new Error('SM2 公钥计算失败：结果为无穷远点');
  }
  return { x: bigToHex32(point.x), y: bigToHex32(point.y) };
}

function computeDigest(message, options, d) {
  const { userId = DEFAULT_USER_ID, publicKey } = options;

  const idBytes = parseUserId(userId);
  const messageBytes = toBytes(message, 'message');

  const derived = jToAffine(jMultiply(d, G));
  if (!derived) {
    throw new Error('SM2 公钥计算失败：结果为无穷远点');
  }

  let signerPublicKey = derived;
  if (publicKey !== undefined && publicKey !== null) {
    const provided = parsePublicKey(publicKey);
    if (!provided) {
      throw new Error('publicKey 不是曲线 sm2p256v1 上的有效点');
    }
    if (provided.x !== derived.x || provided.y !== derived.y) {
      throw new Error('publicKey 与私钥不匹配');
    }
    signerPublicKey = provided;
  }

  const za = computeZA(idBytes, signerPublicKey);
  const digest = sm3(Buffer.concat([za, messageBytes]));
  return hashToBigInt(digest);
}

/**
 * 生成 SM2 签名（GM/T 0003.2-2012）。
 *
 * @param {string|Buffer|Uint8Array} message 待签名消息，字符串按 UTF-8 处理
 * @param {string} privateKeyHex 私钥（十六进制）
 * @param {object} [options]
 * @param {string} [options.userId='1234567812345678'] 用户标识 ID
 * @param {string|Buffer|{x: string, y: string}} [options.publicKey] 公钥，必须与私钥匹配
 * @returns {Buffer} 64 字节签名 r || s
 */
function sign(message, privateKeyHex, options = {}) {
  const settings = options || {};
  const d = parsePrivateKey(privateKeyHex);

  // 签名要求 (1 + d) 在模 n 下可逆，因此 d 不能取 n - 1。
  if (d === N - ONE) {
    throw new Error('私钥必须满足 1 <= d <= n-2（签名时 1+d 需与 n 互素）');
  }

  const digestValue = computeDigest(message, settings, d);

  const dPlusOneInverse = modInverse(d + ONE, N);

  for (let attempt = 0; attempt < 1000; attempt++) {
    const k = randomScalar();
    const point = jToAffine(jMultiply(k, G));
    if (!point) {
      continue;
    }

    const r = mod(digestValue + point.x, N);
    if (r === ZERO || r + k === N) {
      continue;
    }

    const s = mod(dPlusOneInverse * (k - r * d), N);
    if (s === ZERO) {
      continue;
    }

    return Buffer.concat([bigToBuffer32(r), bigToBuffer32(s)]);
  }

  throw new Error('SM2 签名失败：随机数重试次数过多');
}

/** 验签核心：e 为摘要整数，pub 为已校验的曲线点。 */
function verifyCore(e, pub, signature) {
  const { r, s } = signature;
  if (r < ONE || r >= N || s < ONE || s >= N) {
    return false;
  }

  const t = mod(r + s, N);
  if (t === ZERO) {
    return false;
  }

  const left = jMultiply(s, G);
  const right = jMultiply(t, pub);
  const point = jToAffine(jAdd(left, right));
  if (!point) {
    return false;
  }

  return mod(e + point.x, N) === r;
}

/**
 * 验证 SM2 签名。
 *
 * 非法点、r/s 越界、空签名等一律返回 false；参数格式错误抛出中文 Error。
 *
 * @param {string|Buffer|Uint8Array} message 原始消息，字符串按 UTF-8 处理
 * @param {string|Buffer|{x: string, y: string}} publicKey 公钥
 * @param {Buffer|Uint8Array|string} signature 64 字节签名，或 128 位 hex / Base64
 * @param {object} [options]
 * @param {string} [options.userId='1234567812345678'] 用户标识 ID
 * @returns {boolean}
 */
function verify(message, publicKey, signature, options = {}) {
  const settings = options || {};
  const messageBytes = toBytes(message, 'message');
  const idBytes = parseUserId(settings.userId === undefined ? DEFAULT_USER_ID : settings.userId);
  const pub = parsePublicKey(publicKey);
  const parsedSignature = parseSignature(signature);

  if (!pub || !parsedSignature) {
    return false;
  }

  const za = computeZA(idBytes, pub);
  const digestValue = hashToBigInt(sm3(Buffer.concat([za, messageBytes])));
  return verifyCore(digestValue, pub, parsedSignature);
}

/**
 * 验证“已包含 ZA”的 32 字节摘要的签名。
 *
 * @param {Buffer|Uint8Array|string} digest32 32 字节摘要（或 64 位 hex）
 * @param {string|Buffer|{x: string, y: string}} publicKey 公钥
 * @param {Buffer|Uint8Array|string} signature 64 字节签名，或 128 位 hex / Base64
 * @returns {boolean}
 */
function verifyDigest(digest32, publicKey, signature) {
  let digest;
  if (Buffer.isBuffer(digest32) || digest32 instanceof Uint8Array) {
    digest = Buffer.from(digest32);
  } else if (typeof digest32 === 'string' && /^[0-9a-fA-F]{64}$/.test(digest32.trim())) {
    digest = Buffer.from(digest32.trim(), 'hex');
  } else {
    throw new Error('摘要必须是 32 字节（Buffer、Uint8Array 或 64 位十六进制字符串）');
  }

  if (digest.length !== 32) {
    throw new Error('摘要必须是 32 字节');
  }

  const pub = parsePublicKey(publicKey);
  const parsedSignature = parseSignature(signature);
  if (!pub || !parsedSignature) {
    return false;
  }

  return verifyCore(hashToBigInt(digest), pub, parsedSignature);
}

/* ------------------------------------------------------------------ *
 * SM2 公钥加密 / 私钥解密（GM/T 0003.4-2012、GB/T 32918.4-2016）
 * ------------------------------------------------------------------ */

const SM2_CIPHERTEXT_MODES = ['C1C3C2', 'C1C2C3'];

/** 规范化密文布局参数，仅接受 C1C3C2 / C1C2C3；未提供时默认 C1C3C2。 */
function normalizeCipherMode(mode) {
  if (mode === undefined) {
    return 'C1C3C2';
  }
  const value = typeof mode === 'string' ? mode.trim().toUpperCase() : '';
  if (!SM2_CIPHERTEXT_MODES.includes(value)) {
    throw new Error('mode 必须是 "C1C3C2" 或 "C1C2C3"');
  }
  return value;
}

/**
 * 密钥派生函数 KDF（GM/T 0003.4-2012 5.4.3）：以 SM3 为杂凑函数，
 * 输入 Z = x2 || y2，计数器从 1 开始按 32 位大端编码。
 *
 * @param {Buffer} z 共享点坐标拼接
 * @param {number} klen 期望输出字节数
 * @returns {Buffer} 长度为 klen 的密钥流；klen 为 0 时返回空 Buffer
 */
function sm2Kdf(z, klen) {
  if (!Number.isInteger(klen) || klen < 0) {
    throw new Error('KDF 输出长度必须是非负整数');
  }
  if (klen === 0) {
    return Buffer.alloc(0);
  }

  const blocks = Math.ceil(klen / 32);
  const stream = Buffer.alloc(blocks * 32);
  const counter = Buffer.alloc(4);

  for (let i = 1; i <= blocks; i++) {
    counter.writeUInt32BE(i, 0);
    sm3(Buffer.concat([z, counter])).copy(stream, (i - 1) * 32);
  }

  return stream.subarray(0, klen);
}

function isAllZero(bytes) {
  let acc = 0;
  for (let i = 0; i < bytes.length; i++) {
    acc |= bytes[i];
  }
  return acc === 0;
}

/** 定长比较（不提前返回，避免按字节比较带来的时序差异）。 */
function bytesEqual(left, right) {
  if (left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left[i] ^ right[i];
  }
  return diff === 0;
}

/**
 * SM2 公钥加密（GM/T 0003.4-2012）。
 *
 * 密文布局：
 * - mode = 'C1C3C2'（默认）：C1(65B, 04||x||y) || C3(32B) || C2
 * - mode = 'C1C2C3'：C1(65B, 04||x||y) || C2 || C3(32B)
 *
 * 加密过程：k ∈ [1, n-1] 随机；C1 = kG；共享点 (x2, y2) = kP；
 * t = KDF(x2 || y2, klen)；C2 = M xor t；C3 = SM3(x2 || M || y2)。
 * 若 t 全为 0 则重新选取 k（空明文 klen = 0，KDF 输出空串，按规范直接加密）。
 *
 * @param {string|Buffer|Uint8Array} message 明文，字符串按 UTF-8 处理
 * @param {string|Buffer|{x: string, y: string}} publicKey 公钥，支持 04||x||y 或 x||y
 * @param {object} [options]
 * @param {string} [options.mode='C1C3C2'] 密文布局
 * @returns {Buffer} 密文
 */
function encrypt(message, publicKeyHex, options = {}) {
  const settings = options || {};
  const mode = normalizeCipherMode(settings.mode);
  const messageBytes = toBytes(message, 'message');

  const publicKey = parsePublicKey(publicKeyHex);
  if (!publicKey) {
    throw new Error('公钥必须是曲线 sm2p256v1 上的有效点');
  }

  const klen = messageBytes.length;

  for (let attempt = 0; attempt < 1000; attempt++) {
    const k = randomScalar();
    const c1 = jToAffine(jMultiply(k, G));
    if (!c1) {
      continue;
    }

    const shared = jToAffine(jMultiply(k, publicKey));
    if (!shared) {
      continue;
    }

    const x2 = bigToBuffer32(shared.x);
    const y2 = bigToBuffer32(shared.y);
    const t = sm2Kdf(Buffer.concat([x2, y2]), klen);

    // 规范要求 t 全 0 时更换 k 重试；klen = 0（空明文）时 KDF 输出空串，
    // 不存在全 0 的密钥流，按规范可直接生成密文。
    if (klen > 0 && isAllZero(t)) {
      continue;
    }

    const c2 = Buffer.alloc(klen);
    for (let i = 0; i < klen; i++) {
      c2[i] = messageBytes[i] ^ t[i];
    }
    const c3 = sm3(Buffer.concat([x2, messageBytes, y2]));

    const c1Bytes = Buffer.concat([
      Buffer.from([0x04]),
      bigToBuffer32(c1.x),
      bigToBuffer32(c1.y)
    ]);

    return mode === 'C1C3C2'
      ? Buffer.concat([c1Bytes, c3, c2])
      : Buffer.concat([c1Bytes, c2, c3]);
  }

  throw new Error('SM2 加密失败：随机数重试次数过多');
}

function toCiphertextBytes(ciphertext) {
  if (typeof ciphertext === 'string') {
    const text = ciphertext.trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]+$/.test(text) || text.length % 2 !== 0) {
      throw new Error('密文格式错误：十六进制字符串必须是偶数位十六进制');
    }
    return Buffer.from(text, 'hex');
  }
  if (Buffer.isBuffer(ciphertext)) {
    return ciphertext;
  }
  if (ciphertext instanceof Uint8Array) {
    return Buffer.from(ciphertext);
  }
  throw new Error('密文必须是 Buffer、Uint8Array 或十六进制字符串');
}

/**
 * 解析密文首部的 C1 点。规范输出为 65 字节（04 前缀），
 * 同时兼容部分实现使用的 64 字节无前缀形式。
 */
function parseCiphertextC1(bytes) {
  const candidates = [];
  if (bytes.length >= 1 && bytes[0] === 0x04) {
    candidates.push(65);
  }
  candidates.push(64);

  for (const c1Length of candidates) {
    if (bytes.length < c1Length + 32) {
      continue;
    }
    const start = c1Length === 65 ? 1 : 0;
    const x = BigInt(`0x${bytes.subarray(start, start + 32).toString('hex')}`);
    const y = BigInt(`0x${bytes.subarray(start + 32, start + 64).toString('hex')}`);
    if (isOnCurve(x, y)) {
      return { point: { x, y }, c1Length };
    }
  }

  if (bytes.length < 64 + 32) {
    throw new Error(`SM2 解密失败：密文长度不足（至少 96 字节，实际 ${bytes.length} 字节）`);
  }
  throw new Error('SM2 解密失败：C1 不是曲线 sm2p256v1 上的有效点');
}

/**
 * SM2 私钥解密（GM/T 0003.4-2012）。
 *
 * 校验流程：C1 必须在曲线上；S = d*C1；t = KDF(x2 || y2, klen)；
 * M = C2 xor t；C3 = SM3(x2 || M || y2) 必须与密文中的 C3 一致。
 *
 * @param {Buffer|Uint8Array|string} ciphertext 密文
 * @param {string} privateKeyHex 私钥（十六进制）
 * @param {object} [options]
 * @param {string} [options.mode='C1C3C2'] 密文布局
 * @returns {Buffer} 明文
 */
function decrypt(ciphertext, privateKeyHex, options = {}) {
  const settings = options || {};
  const mode = normalizeCipherMode(settings.mode);

  const bytes = toCiphertextBytes(ciphertext);
  const { point: c1, c1Length } = parseCiphertextC1(bytes);
  const d = parsePrivateKey(privateKeyHex);

  const shared = jToAffine(jMultiply(d, c1));
  if (!shared) {
    throw new Error('SM2 解密失败：共享点为无穷远点');
  }

  const body = bytes.subarray(c1Length);
  let c2;
  let c3;
  if (mode === 'C1C3C2') {
    c3 = body.subarray(0, 32);
    c2 = body.subarray(32);
  } else {
    c2 = body.subarray(0, body.length - 32);
    c3 = body.subarray(body.length - 32);
  }

  const x2 = bigToBuffer32(shared.x);
  const y2 = bigToBuffer32(shared.y);
  const t = sm2Kdf(Buffer.concat([x2, y2]), c2.length);

  const message = Buffer.alloc(c2.length);
  for (let i = 0; i < c2.length; i++) {
    message[i] = c2[i] ^ t[i];
  }

  const expected = sm3(Buffer.concat([x2, message, y2]));
  if (!bytesEqual(expected, c3)) {
    throw new Error('SM2 解密失败：C3 校验不通过');
  }

  return message;
}

module.exports = {
  sm3,
  getPublicKey,
  sign,
  verify,
  verifyDigest,
  encrypt,
  decrypt
};
