'use strict';

/**
 * RSA 密文/签名复算核对辅助模块（CommonJS，仅依赖 node:crypto）。
 *
 * 关键结论：
 *   - RSA 加密（PKCS#1 v1.5 与 OAEP）都带随机填充，同一明文、同一公钥
 *     每次加密得到的密文都不同，所以“重新加密后与抓包密文逐字节比对”
 *     在数学上不成立。
 *   - RSA PKCS#1 v1.5 签名是确定性的：相同私钥、相同数据、相同摘要算法，
 *     每次得到的签名完全相同，可以复算后逐字节比对。
 *   - RSA-PSS 签名带随机盐，不属于可逐字节复算的确定性签名。
 *
 * 本模块只做辅助判断与复算，不涉及网络抓包，也不会修改任何密钥材料。
 */

const crypto = require('node:crypto');

const RSA_PADDINGS = Object.freeze({
  pkcs1: crypto.constants.RSA_PKCS1_PADDING,
  oaep: crypto.constants.RSA_PKCS1_OAEP_PADDING,
});

const DEFAULT_SIGN_HASH = 'sha256';
const DEFAULT_OAEP_HASH = 'sha256';

/**
 * 把待签名/待验签数据统一转换为 Buffer。
 * 字符串按 UTF-8 处理。
 *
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
 *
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
 * 解析 PEM 密钥并判断它是公钥还是私钥。
 * 私钥优先：createPrivateKey 只接受私钥，失败后再尝试 createPublicKey。
 *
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
 *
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
 * 从私钥或公钥得到对应的公钥 KeyObject。
 *
 * @param {{ type: 'public'|'private', keyObject: crypto.KeyObject }} parsed
 * @returns {crypto.KeyObject}
 */
function toPublicKey(parsed) {
  return parsed.type === 'public'
    ? parsed.keyObject
    : crypto.createPublicKey(parsed.keyObject);
}

/**
 * 读取选项对象。
 *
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
 * 校验摘要算法名称。
 *
 * @param {unknown} hash
 * @param {string} fallback
 * @param {string} optionName
 * @returns {string}
 */
function normalizeHash(hash, fallback, optionName) {
  const value = hash === undefined ? fallback : hash;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${optionName} 必须是非空的摘要算法名称，例如 "sha256"。`);
  }
  return value.trim();
}

/**
 * 校验解密填充模式，只接受 pkcs1 / oaep（大小写不敏感）。
 *
 * @param {unknown} padding
 * @returns {'pkcs1'|'oaep'}
 */
function normalizePadding(padding) {
  const value = padding === undefined ? 'pkcs1' : padding;
  if (typeof value !== 'string') {
    throw new Error('padding 必须是 "pkcs1" 或 "oaep"。');
  }
  const name = value.trim().toLowerCase();
  if (name === 'pkcs1' || name === 'pkcs1v15' || name === 'pkcs1_v1_5') {
    return 'pkcs1';
  }
  if (name === 'oaep') {
    return 'oaep';
  }
  throw new Error(`不支持的 padding 值："${value}"，仅支持 "pkcs1" 或 "oaep"。`);
}

/**
 * 校验密文编码，只接受 base64 / hex（大小写不敏感）。
 *
 * @param {unknown} encoding
 * @returns {'base64'|'hex'}
 */
function normalizeCiphertextEnc(encoding) {
  const value = encoding === undefined ? 'base64' : encoding;
  if (typeof value !== 'string') {
    throw new Error('ciphertextEnc 必须是 "base64" 或 "hex"。');
  }
  const name = value.trim().toLowerCase();
  if (name === 'base64' || name === 'hex') {
    return name;
  }
  throw new Error(`不支持的 ciphertextEnc 值："${value}"，仅支持 "base64" 或 "hex"。`);
}

/**
 * 把 node:crypto 的英文错误包装成带中文前缀的 Error，同时保留原始错误。
 *
 * @param {string} prefix
 * @param {unknown} error
 * @returns {Error}
 */
function wrapCryptoError(prefix, error) {
  const detail = error && typeof error.message === 'string' ? error.message : String(error);
  return new Error(`${prefix}：${detail}`, { cause: error });
}

/**
 * 严格解码 base64 字符串（允许空白字符与缺失的尾部 "="）。
 *
 * @param {string} value
 * @param {string} label
 * @returns {Buffer}
 */
function decodeBase64(value, label) {
  const compact = String(value).replace(/\s+/g, '');
  if (compact === '') {
    throw new Error(`${label}不能为空。`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error(`${label}不是有效的 base64 字符串。`);
  }
  if (compact.length % 4 === 1) {
    throw new Error(`${label}不是有效的 base64 字符串（长度不合法）。`);
  }

  const padded = compact + '='.repeat((4 - (compact.length % 4)) % 4);
  const buffer = Buffer.from(padded, 'base64');
  const canonical = buffer.toString('base64').replace(/=+$/u, '');
  if (canonical !== compact.replace(/=+$/u, '')) {
    throw new Error(`${label}不是有效的 base64 字符串（编码不规范）。`);
  }
  return buffer;
}

/**
 * 严格解码 hex 字符串（允许空白字符与可选的 0x 前缀）。
 *
 * @param {string} value
 * @param {string} label
 * @returns {Buffer}
 */
function decodeHex(value, label) {
  let compact = String(value).replace(/\s+/g, '');
  if (/^0x/iu.test(compact)) {
    compact = compact.slice(2);
  }
  if (compact === '') {
    throw new Error(`${label}不能为空。`);
  }
  if (!/^[0-9a-fA-F]+$/.test(compact) || compact.length % 2 !== 0) {
    throw new Error(`${label}不是有效的 hex 字符串（应为偶数个十六进制字符）。`);
  }
  return Buffer.from(compact, 'hex');
}

/**
 * 计算 RSA 模数的字节长度（签名长度与模数长度一致）。
 *
 * @param {crypto.KeyObject} keyObject
 * @returns {number}
 */
function modulusBytes(keyObject) {
  const details = keyObject.asymmetricKeyDetails || {};
  const modulusLength = Number(details.modulusLength);
  if (!Number.isInteger(modulusLength) || modulusLength <= 0) {
    return 0;
  }
  return Math.ceil(modulusLength / 8);
}

/**
 * 解析待比对的签名字符串。
 * 支持 Buffer / TypedArray、base64 字符串以及 hex 字符串。
 * 当字符串全部由十六进制字符组成且长度正好等于模数字节数的两倍时，
 * 优先按 hex 解析，否则按 base64 解析。
 *
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} value
 * @param {number} expectedLength 期望的签名字节长度（模数字节数）
 * @returns {Buffer}
 */
function decodeSignature(value, expectedLength) {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return toBuffer(value, '签名');
  }
  if (typeof value !== 'string') {
    throw new TypeError('签名必须是 Buffer、base64 字符串或 hex 字符串。');
  }

  const compact = value.replace(/\s+/g, '');
  if (compact === '') {
    throw new Error('签名不能为空。');
  }
  if (/^0x/iu.test(compact)) {
    return decodeHex(compact, '签名');
  }
  if (
    expectedLength > 0
    && compact.length === expectedLength * 2
    && /^[0-9a-fA-F]+$/.test(compact)
  ) {
    return Buffer.from(compact, 'hex');
  }
  return decodeBase64(compact, '签名');
}

/**
 * 检查 PEM 密钥的归属、位数，并计算公钥 DER 的 SHA-256 指纹。
 *
 * 指纹始终基于“由该密钥推导出的公钥”的 SPKI DER 计算，因此同一密钥对
 * 中的公钥 PEM 与私钥 PEM 会得到相同的 fingerprintSha256。
 *
 * @param {string|Buffer} pem 公钥或私钥 PEM
 * @returns {{ type: 'public'|'private', bits: number, modulusLength: number, fingerprintSha256: string }}
 */
function inspectKey(pem) {
  const parsed = parseKey(pem);
  const keyObject = assertRsa(parsed, 'inspectKey');
  const publicKey = toPublicKey(parsed);

  const publicDer = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprintSha256 = crypto.createHash('sha256').update(publicDer).digest('hex');

  const details = keyObject.asymmetricKeyDetails || {};
  const modulusLength = Number.isInteger(details.modulusLength) ? details.modulusLength : 0;

  return {
    type: parsed.type,
    bits: modulusLength,
    modulusLength,
    fingerprintSha256,
  };
}

/**
 * 判断“重新加密后与抓包密文逐字节比对”是否可行。
 *
 * RSA 加密的 PKCS#1 v1.5 与 OAEP 填充都包含随机量，因此对同一明文、
 * 同一把公钥重新加密，得到的密文与抓包密文几乎必然不同。本函数对
 * pkcs1 / oaep 都返回 possible: false，并给出可直接展示在 UI 上的中文说明。
 *
 * @param {'pkcs1'|'oaep'|string} padding
 * @returns {{ possible: false, reason: string }}
 */
function canReencryptMatch(padding) {
  const raw = typeof padding === 'string' ? padding.trim() : String(padding);
  const name = raw.toLowerCase();
  const isPkcs1 = name === 'pkcs1' || name === 'pkcs1v15' || name === 'pkcs1_v1_5';
  const isOaep = name === 'oaep';

  if (isPkcs1) {
    return {
      possible: false,
      reason: 'RSA PKCS#1 v1.5 加密会填充至少 8 字节随机数据（PS），同一明文每次加密得到的密文都不同，'
        + '因此不能通过“重新加密后与抓包密文逐字节比对”来核对。只有 PKCS#1 v1.5 签名是确定性的，可以复算比对。',
    };
  }
  if (isOaep) {
    return {
      possible: false,
      reason: 'RSA-OAEP 加密会使用随机种子生成掩码，同一明文每次加密得到的密文都不同，'
        + '因此不能通过“重新加密后与抓包密文逐字节比对”来核对。只有 PKCS#1 v1.5 签名是确定性的，可以复算比对。',
    };
  }
  return {
    possible: false,
    reason: `不支持的填充模式“${raw}”，无法复算比对；而且 RSA 加密（PKCS#1 v1.5 与 OAEP）都带随机填充，`
      + '同一明文每次加密的密文都不同。只有 PKCS#1 v1.5 签名是确定性的，可以复算比对。',
  };
}

/**
 * 使用私钥生成确定性的 RSA PKCS#1 v1.5 签名。
 *
 * 相同私钥、相同数据、相同 hash 参数下，返回的签名逐字节相同，可用于
 * 与抓包得到的签名比对。RSA-PSS 使用随机盐，不属于本函数的确定性范畴。
 *
 * @param {string|Buffer} pem 私钥 PEM
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} data 待签名数据
 * @param {{ hash?: string }} [options]
 * @returns {Buffer} PKCS#1 v1.5 签名
 */
function signDeterministic(pem, data, options) {
  const opts = readOptions(options);
  const hash = normalizeHash(opts.hash, DEFAULT_SIGN_HASH, 'hash');
  const parsed = parseKey(pem);
  const keyObject = assertRsa(parsed, 'RSA 签名');

  if (parsed.type !== 'private') {
    throw new Error('RSA 确定性签名需要私钥（PRIVATE KEY / RSA PRIVATE KEY），当前提供的是公钥。');
  }
  const payload = toBuffer(data, '待签名数据');

  try {
    return crypto.sign(hash, payload, {
      key: keyObject,
      padding: crypto.constants.RSA_PKCS1_PADDING,
    });
  } catch (error) {
    throw wrapCryptoError('RSA PKCS#1 v1.5 签名失败', error);
  }
}

/**
 * 使用公钥验证 RSA PKCS#1 v1.5 签名。
 *
 * 也接受私钥 PEM（自动推导出对应公钥）。签名不匹配、签名格式错误或
 * 摘要算法不支持时返回 false；PEM 本身非法时抛出中文错误。
 *
 * @param {string|Buffer} pem 公钥或私钥 PEM
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} data 原始数据
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} signature 签名（Buffer、base64 或 hex）
 * @param {{ hash?: string }} [options]
 * @returns {boolean}
 */
function verifySignature(pem, data, signature, options) {
  const opts = readOptions(options);
  const hash = normalizeHash(opts.hash, DEFAULT_SIGN_HASH, 'hash');
  const parsed = parseKey(pem);
  const keyObject = assertRsa(parsed, 'RSA 验签');
  const publicKey = toPublicKey(parsed);
  const payload = toBuffer(data, '待验签数据');
  const expectedLength = modulusBytes(keyObject);

  let signatureBuffer;
  try {
    signatureBuffer = decodeSignature(signature, expectedLength);
  } catch {
    return false;
  }
  if (signatureBuffer.length === 0) {
    return false;
  }

  try {
    return crypto.verify(
      hash,
      payload,
      {
        key: publicKey,
        padding: crypto.constants.RSA_PKCS1_PADDING,
      },
      signatureBuffer,
    ) === true;
  } catch {
    return false;
  }
}

/**
 * 用私钥复算签名，并与抓到的签名逐字节比对。
 *
 * @param {object} params
 * @param {string|Buffer} params.pem 私钥 PEM（用于复算）
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} params.data 原始数据
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} params.signature 抓到的签名（Buffer、base64 或 hex）
 * @param {string} [params.hash='sha256'] 摘要算法
 * @returns {{ ok: boolean, match: boolean, computedB64: string|null, error?: string }}
 *   ok 表示复算流程是否成功；match 表示抓到签名与复算签名是否逐字节一致；
 *   computedB64 是复算签名的 base64 表示，失败时为 null。
 */
function compareSignature(params) {
  const result = {
    ok: false,
    match: false,
    computedB64: null,
  };

  try {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      throw new TypeError('compareSignature 需要一个包含 pem、data、signature 的对象参数。');
    }
    if (params.pem === undefined) {
      throw new Error('compareSignature 缺少 pem（用于复算签名的私钥 PEM）。');
    }
    if (params.data === undefined) {
      throw new Error('compareSignature 缺少 data（原始数据）。');
    }
    if (params.signature === undefined) {
      throw new Error('compareSignature 缺少 signature（抓到的签名）。');
    }

    const computed = signDeterministic(params.pem, params.data, { hash: params.hash });
    result.computedB64 = computed.toString('base64');

    let provided;
    try {
      provided = decodeSignature(params.signature, computed.length);
    } catch (error) {
      const detail = error && typeof error.message === 'string' ? error.message : String(error);
      result.error = `无法解析待比对的签名：${detail}`;
      return result;
    }

    result.ok = true;
    result.match = provided.length === computed.length
      && crypto.timingSafeEqual(provided, computed);
    return result;
  } catch (error) {
    result.error = error && typeof error.message === 'string' ? error.message : String(error);
    return result;
  }
}

/**
 * 用私钥解密 RSA 密文。
 *
 * 公钥 PEM 会抛出中文错误。ciphertext 支持 Buffer，或按 ciphertextEnc
 * 指定为 base64 / hex 字符串。
 *
 * @param {string|Buffer} pem 私钥 PEM
 * @param {string|Buffer|ArrayBuffer|ArrayBufferView} ciphertext 密文
 * @param {{ padding?: 'pkcs1'|'oaep', oaepHash?: string, ciphertextEnc?: 'base64'|'hex' }} [options]
 * @returns {Buffer} 明文
 */
function decryptWithPrivateKey(pem, ciphertext, options) {
  const opts = readOptions(options);
  const paddingName = normalizePadding(opts.padding);
  const oaepHash = normalizeHash(opts.oaepHash, DEFAULT_OAEP_HASH, 'oaepHash');
  const ciphertextEnc = normalizeCiphertextEnc(opts.ciphertextEnc);

  const parsed = parseKey(pem);
  const keyObject = assertRsa(parsed, 'RSA 私钥解密');
  if (parsed.type !== 'private') {
    throw new Error('RSA 私钥解密需要私钥（PRIVATE KEY / RSA PRIVATE KEY），当前提供的是公钥。');
  }

  let ciphertextBuffer;
  if (Buffer.isBuffer(ciphertext)) {
    ciphertextBuffer = ciphertext;
  } else if (ciphertext instanceof ArrayBuffer || ArrayBuffer.isView(ciphertext)) {
    ciphertextBuffer = toBuffer(ciphertext, '密文');
  } else if (typeof ciphertext === 'string') {
    if (ciphertext.trim() === '') {
      throw new Error('RSA 密文不能为空，请提供 base64 或 hex 字符串。');
    }
    ciphertextBuffer = ciphertextEnc === 'hex'
      ? decodeHex(ciphertext, 'RSA 密文')
      : decodeBase64(ciphertext, 'RSA 密文');
  } else {
    throw new TypeError('RSA 密文必须是字符串、Buffer 或 TypedArray。');
  }

  if (ciphertextBuffer.length === 0) {
    throw new Error('RSA 密文不能为空。');
  }

  const decryptOptions = {
    key: keyObject,
    padding: RSA_PADDINGS[paddingName],
  };
  if (paddingName === 'oaep') {
    decryptOptions.oaepHash = oaepHash;
  }

  try {
    return crypto.privateDecrypt(decryptOptions, ciphertextBuffer);
  } catch (error) {
    throw wrapCryptoError('RSA 私钥解密失败', error);
  }
}

/**
 * 返回可用于 UI 的中文说明，解释为什么 RSA 加密不能复算比对、
 * 而 PKCS#1 v1.5 签名可以。
 *
 * @returns {string}
 */
function explainEncryptionRandomness() {
  return 'RSA 加密不能通过“重新加密后逐字节比对”来核对密文：'
    + 'PKCS#1 v1.5 加密会加入至少 8 字节的随机填充（PS），'
    + 'RSA-OAEP 加密会使用随机种子生成掩码，'
    + '因此同一明文、同一公钥每次加密得到的密文都不同，抓包密文无法用公钥复算复现。'
    + '可以复算比对的是 RSA PKCS#1 v1.5 签名：相同私钥、相同数据和相同摘要算法下，'
    + '签名结果是确定性的；RSA-PSS 签名带随机盐，也不适合逐字节比对。'
    + '建议对密文改用私钥解密后核对明文，或改为核对 PKCS#1 v1.5 签名。';
}

module.exports = {
  inspectKey,
  canReencryptMatch,
  signDeterministic,
  verifySignature,
  compareSignature,
  decryptWithPrivateKey,
  explainEncryptionRandomness,
};
