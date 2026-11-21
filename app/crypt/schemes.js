'use strict';

/**
 * 加解密方案（scheme）的序列化、校验、合并与导入导出。
 *
 * 方案用于把加解密工作台里的一串步骤保存成 JSON 文件，便于复现、备份与
 * 团队共享。本模块只处理数据结构，不做实际的加解密运算，也不读写文件；
 * 所有函数在参数非法时抛出中文 Error，方便直接展示给用户。
 *
 * 版本：
 *  - version 2（CURRENT_VERSION）：
 *      { version, name, createdAt, note, inputEnc, outputEnc, steps }
 *  - version 1（旧格式）：
 *      { name, steps }（可选 note / inputEnc / outputEnc）
 *    parse / fromImportBundle 会自动补齐默认值并升级为 version 2。
 *
 * 步骤（step）的通用约定：
 *  - type 必填，取值见 STEP_TYPES；
 *  - 未识别字段会原样保留（前向兼容），未来版本新增参数时不会丢数据；
 *  - 任意层级出现 __proto__ / constructor / prototype 键都会被拒绝，
 *    防止导入恶意 JSON 时发生原型污染；
 *  - 只接受可 JSON 序列化的普通对象、数组与原始值：拒绝函数、Symbol、
 *    BigInt、Date / Buffer 等非普通对象、NaN / Infinity 与循环引用。
 *
 * 缺省时写入规范化结果的默认值：
 *  - 对称算法：dir=decrypt、mode=cbc、padding=auto、keySource=literal、
 *    keyEnc=ivEnc=utf8；keySource=kdf 时 kdfAlgo=evp-md5、saltEnc=utf8，
 *    PBKDF2 的 iterations=100000；
 *  - rsa：padding=pkcs1、oaepHash=sha256（OAEP 时）、hash=sha256（签名/验签）、
 *    sigEnc=base64（验签时）；
 *  - sm2：userId=1234567812345678、sigEnc=base64（验签时）；
 *  - b64 / hex / url：dir=decode（与工作台运行时的缺省方向一致）；
 *  - hash / hmac：alg=sha256；hmac 的 keyEnc=utf8；
 *  - kdf（独立步骤）：algo=evp-md5、saltEnc=utf8。
 *
 * 关于独立的 kdf 步骤：
 *   kdf 本身不消费也不产出数据，只描述“密钥怎么派生”。本模块把它当作合法的
 *   说明性步骤接受并原样保留（这样导出/导入不会丢信息），但不会让它参与任何
 *   数据变换，实际执行流水线时可以安全跳过它。对称算法步骤若需要派生密钥，
 *   应使用 keySource: 'kdf' + kdfAlgo / password / salt 等字段，而不是依赖
 *   独立的 kdf 步骤。
 */

/** 当前方案格式版本。 */
const CURRENT_VERSION = 2;

/** 步骤类型白名单。 */
const STEP_TYPES = Object.freeze([
  'aes',
  'des',
  '3des',
  'sm4',
  'rsa',
  'sm2',
  'hash',
  'hmac',
  'b64',
  'hex',
  'url',
  'kdf',
]);

/** 各算法允许的模式（与工作台/Node 实际支持的能力保持一致）。 */
const MODES = Object.freeze({
  aes: Object.freeze(['cbc', 'ecb', 'ctr', 'cfb', 'ofb', 'gcm']),
  des: Object.freeze(['cbc', 'ecb', 'ctr', 'cfb', 'ofb']),
  '3des': Object.freeze(['cbc', 'ecb', 'ctr', 'cfb', 'ofb']),
  sm4: Object.freeze(['cbc', 'ecb']),
});

/** 对称算法的填充方式；pkcs7 是 auto 的别名，规范化时统一为 auto。 */
const SYMMETRIC_PADDINGS = Object.freeze(['auto', 'none', 'pkcs7']);

/** 对称算法的方向。 */
const SYMMETRIC_DIRS = Object.freeze(['encrypt', 'decrypt']);

/** RSA 允许的方向与填充方式。 */
const RSA_DIRS = Object.freeze(['encrypt', 'decrypt', 'sign', 'verify']);
const RSA_PADDINGS = Object.freeze(['pkcs1', 'oaep']);

/** SM2 允许的方向。 */
const SM2_DIRS = Object.freeze(['encrypt', 'decrypt', 'sign', 'verify']);

/** b64 / hex / url 只允许编码或解码。 */
const CODEC_DIRS = Object.freeze(['encode', 'decode']);

/** kdf.js 支持的派生算法。 */
const KDF_ALGOS = Object.freeze([
  'evp-md5',
  'evp-sha256',
  'pbkdf2-sha256',
  'pbkdf2-sha1',
]);

/** 方案输入/输出以及 key/iv/salt 等字段允许的编码。 */
const ENCODINGS = Object.freeze(['utf8', 'base64', 'hex']);

/** 出现在任意层级都会被拒绝的危险键。 */
const DANGEROUS_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

/** 普通对象判定（允许 Object.create(null)）。 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 拼字段路径，用于错误信息。 */
function childPath(parent, key) {
  return parent ? `${parent}.${key}` : String(key);
}

/**
 * 深拷贝一份可安全 JSON 序列化的数据，同时拦截危险键与不可序列化的值。
 *
 * @param {*} value 待拷贝的值
 * @param {string} path 当前字段路径（用于错误信息）
 * @param {Set<object>} stack 当前递归栈，用于检测循环引用
 * @returns {*} 拷贝结果；undefined 表示该成员应被忽略
 */
function cloneSafe(value, path, stack) {
  if (value === null) return null;

  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`字段 "${path}" 是 NaN / Infinity，无法序列化为 JSON`);
    }
    return value;
  }
  if (type === 'undefined') return undefined;
  if (type === 'function') {
    throw new Error(`字段 "${path}" 是函数，无法序列化为 JSON`);
  }
  if (type === 'symbol') {
    throw new Error(`字段 "${path}" 是 Symbol，无法序列化为 JSON`);
  }
  if (type === 'bigint') {
    throw new Error(`字段 "${path}" 是 BigInt，无法序列化为 JSON`);
  }

  if (stack.has(value)) {
    throw new Error(`字段 "${path}" 存在循环引用，无法序列化为 JSON`);
  }
  stack.add(value);

  try {
    if (Array.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length; i++) {
        const item = cloneSafe(value[i], `${path}[${i}]`, stack);
        out.push(item === undefined ? null : item);
      }
      return out;
    }

    if (!isPlainObject(value)) {
      throw new Error(`字段 "${path}" 不是普通对象，无法序列化为 JSON`);
    }

    const out = {};
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.includes(key)) {
        throw new Error(
          `字段 "${childPath(path, key)}" 是危险键，方案中不允许出现 __proto__ / constructor / prototype`,
        );
      }
      const item = cloneSafe(value[key], childPath(path, key), stack);
      if (item !== undefined) out[key] = item;
    }
    return out;
  } finally {
    stack.delete(value);
  }
}

/** 构造带步骤序号的中文错误。 */
function invalidStep(index, type, message) {
  const label = type ? `第 ${index + 1} 步（${type}）` : `第 ${index + 1} 步`;
  return new Error(`${label}：${message}`);
}

/**
 * 读取并规范化枚举字段。
 *
 * 空值（undefined / null / ''）会使用 fallback；fallback 为 undefined 时表示
 * 该字段必填。字符串会 trim 并转小写后再比对白名单。
 */
function readEnum(step, field, allowed, fallback, index, type) {
  const value = step[field];

  if (value === undefined || value === null || value === '') {
    if (fallback === undefined) {
      throw invalidStep(index, type, `缺少 ${field}，仅支持 ${allowed.join(' / ')}`);
    }
    step[field] = fallback;
    return fallback;
  }

  if (typeof value !== 'string') {
    throw invalidStep(index, type, `${field} 必须是字符串`);
  }

  const normalized = value.trim().toLowerCase();
  if (!allowed.includes(normalized)) {
    throw invalidStep(
      index,
      type,
      `${field} 非法："${value}"，仅支持 ${allowed.join(' / ')}`,
    );
  }

  step[field] = normalized;
  return normalized;
}

/** 读取算法名：任意非空字符串，trim 后转小写（不限定 openssl 算法集合）。 */
function readAlg(step, field, fallback, index, type) {
  const value = step[field];

  if (value === undefined || value === null || value === '') {
    step[field] = fallback;
    return fallback;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidStep(index, type, `${field} 必须是非空字符串`);
  }

  const normalized = value.trim().toLowerCase();
  step[field] = normalized;
  return normalized;
}

/** 字段存在时校验为非空字符串算法名。 */
function validateOptionalAlg(step, field, index, type) {
  const value = step[field];
  if (value === undefined || value === null || value === '') return;
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidStep(index, type, `${field} 必须是非空字符串`);
  }
  step[field] = value.trim().toLowerCase();
}

/** 字段存在时校验为字符串。 */
function validateOptionalString(step, field, index, type) {
  const value = step[field];
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') {
    throw invalidStep(index, type, `${field} 必须是字符串`);
  }
}

/** 读取并校验非空字符串字段，返回原值（不做 trim，密钥/签名可能含空白）。 */
function requireNonEmptyString(step, field, index, type, message) {
  const value = step[field];
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    throw invalidStep(index, type, message || `缺少 ${field}`);
  }
  if (typeof value !== 'string') {
    throw invalidStep(index, type, `${field} 必须是字符串`);
  }
  return value;
}

/** 读取带默认值的正整数。 */
function readInt(step, field, min, fallback, index, type) {
  const value = step[field];

  if (value === undefined || value === null) {
    step[field] = fallback;
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw invalidStep(index, type, `${field} 必须是${min >= 1 ? '正' : '非负'}整数`);
  }
  return value;
}

/** 字段存在时校验为整数。 */
function validateOptionalInt(step, field, min, index, type) {
  const value = step[field];
  if (value === undefined || value === null) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw invalidStep(index, type, `${field} 必须是${min >= 1 ? '正' : '非负'}整数`);
  }
}

/** 规范化 keySource。 */
function normalizeKeySource(step, index, type) {
  const raw = step.keySource;
  let keySource;

  if (raw === undefined || raw === null || raw === '') {
    keySource = 'literal';
  } else if (typeof raw !== 'string') {
    throw invalidStep(index, type, 'keySource 必须是字符串');
  } else {
    keySource = raw.trim().toLowerCase();
  }

  if (keySource !== 'literal' && keySource !== 'kdf') {
    throw invalidStep(index, type, `keySource 非法："${String(raw)}"，仅支持 literal / kdf`);
  }

  step.keySource = keySource;
  return keySource;
}

/**
 * 校验并规范化 KDF 参数。
 *
 * @param {object} step 步骤对象（会被原地规范化）
 * @param {number} index 步骤下标
 * @param {string} type 步骤类型（用于错误信息）
 * @param {'kdfAlgo'|'algo'} algoField 算法字段名：对称步骤用 kdfAlgo，独立 kdf 步骤用 algo
 * @returns {string} 规范化后的算法名
 */
function normalizeKdfParams(step, index, type, algoField) {
  const algo = readEnum(step, algoField, KDF_ALGOS, 'evp-md5', index, type);

  validateOptionalString(step, 'password', index, type);
  validateOptionalString(step, 'salt', index, type);
  step.saltEnc = readEnum(step, 'saltEnc', ENCODINGS, 'utf8', index, type);

  if (algo.startsWith('pbkdf2')) {
    // 与 kdf.js 的 DEFAULT_PBKDF2_ITERATIONS 保持一致。
    step.iterations = readInt(step, 'iterations', 1, 100000, index, type);
  } else {
    validateOptionalInt(step, 'iterations', 1, index, type);
  }

  validateOptionalInt(step, 'keyLen', 1, index, type);
  validateOptionalInt(step, 'ivLen', 0, index, type);

  return algo;
}

/** 校验并规范化对称算法步骤（aes / des / 3des / sm4）。 */
function normalizeSymmetricStep(step, index, type) {
  const keySource = normalizeKeySource(step, index, type);

  if (keySource === 'kdf') {
    // kdf 派生：不要求 key，password / salt 交给运行时处理。
    normalizeKdfParams(step, index, type, 'kdfAlgo');
  } else {
    requireNonEmptyString(
      step,
      'key',
      index,
      type,
      '缺少 key（直接填密钥，或设置 keySource: "kdf" 使用口令派生）',
    );
    step.keyEnc = readEnum(step, 'keyEnc', ENCODINGS, 'utf8', index, type);
    step.ivEnc = readEnum(step, 'ivEnc', ENCODINGS, 'utf8', index, type);
    validateOptionalString(step, 'iv', index, type);
  }

  step.dir = readEnum(step, 'dir', SYMMETRIC_DIRS, 'decrypt', index, type);
  step.mode = readEnum(step, 'mode', MODES[type], 'cbc', index, type);

  const padding = readEnum(step, 'padding', SYMMETRIC_PADDINGS, 'auto', index, type);
  step.padding = padding === 'pkcs7' ? 'auto' : padding;

  validateOptionalString(step, 'authTag', index, type);
  validateOptionalString(step, 'aad', index, type);
  if (step.mode === 'gcm' || step.authTagEnc !== undefined) {
    step.authTagEnc = readEnum(step, 'authTagEnc', ENCODINGS, 'base64', index, type);
  }

  return step;
}

/** 校验并规范化 RSA 步骤。 */
function normalizeRsaStep(step, index, type) {
  const dir = readEnum(step, 'dir', RSA_DIRS, undefined, index, type);

  requireNonEmptyString(step, 'key', index, type, '缺少 key（RSA 需要 PEM 公钥或私钥）');

  const padding = readEnum(step, 'padding', RSA_PADDINGS, 'pkcs1', index, type);
  if (padding === 'oaep') {
    readAlg(step, 'oaepHash', 'sha256', index, type);
  } else {
    validateOptionalAlg(step, 'oaepHash', index, type);
  }

  if (dir === 'sign' || dir === 'verify') {
    readAlg(step, 'hash', 'sha256', index, type);
  } else {
    validateOptionalAlg(step, 'hash', index, type);
  }

  if (dir === 'verify') {
    validateOptionalString(step, 'signature', index, type);
    step.sigEnc = readEnum(step, 'sigEnc', ENCODINGS, 'base64', index, type);
  }

  return step;
}

/** 校验并规范化 SM2 步骤。 */
function normalizeSm2Step(step, index, type) {
  const dir = readEnum(step, 'dir', SM2_DIRS, undefined, index, type);

  if (dir === 'encrypt' || dir === 'verify') {
    requireNonEmptyString(
      step,
      'publicKey',
      index,
      type,
      `sm2 的 ${dir} 方向需要 publicKey`,
    );
  }
  if (dir === 'decrypt' || dir === 'sign') {
    requireNonEmptyString(
      step,
      'privateKey',
      index,
      type,
      `sm2 的 ${dir} 方向需要 privateKey`,
    );
  }

  // 另一个密钥如果也提供了，只做类型检查，保留给工作台切换方向时使用。
  validateOptionalString(step, 'publicKey', index, type);
  validateOptionalString(step, 'privateKey', index, type);
  validateOptionalString(step, 'signature', index, type);

  if (step.userId === undefined || step.userId === null || step.userId === '') {
    step.userId = '1234567812345678';
  } else {
    requireNonEmptyString(step, 'userId', index, type, 'userId 必须是非空字符串');
  }

  if (dir === 'verify') {
    step.sigEnc = readEnum(step, 'sigEnc', ENCODINGS, 'base64', index, type);
  }

  return step;
}

/** 校验并规范化 hash 步骤。 */
function normalizeHashStep(step, index, type) {
  readAlg(step, 'alg', 'sha256', index, type);
  return step;
}

/** 校验并规范化 hmac 步骤（HMAC 必须有密钥）。 */
function normalizeHmacStep(step, index, type) {
  readAlg(step, 'alg', 'sha256', index, type);
  requireNonEmptyString(step, 'key', index, type, 'hmac 步骤缺少 key（HMAC 密钥）');
  step.keyEnc = readEnum(step, 'keyEnc', ENCODINGS, 'utf8', index, type);
  return step;
}

/** 校验并规范化单个步骤，返回深拷贝后的规范化结果。 */
function normalizeStep(step, index) {
  if (!isPlainObject(step)) {
    throw invalidStep(index, '', '步骤必须是对象');
  }

  let out;
  try {
    out = cloneSafe(step, '', new Set());
  } catch (err) {
    throw invalidStep(index, '', err.message);
  }

  const rawType = out.type;
  if (rawType === undefined || rawType === null || rawType === '') {
    throw invalidStep(index, '', '缺少 type（算法类型）');
  }
  if (typeof rawType !== 'string') {
    throw invalidStep(index, '', 'type 必须是字符串');
  }

  const type = rawType.trim().toLowerCase();
  if (!STEP_TYPES.includes(type)) {
    throw invalidStep(
      index,
      rawType,
      `type 不受支持："${rawType}"，仅支持 ${STEP_TYPES.join(' / ')}`,
    );
  }
  out.type = type;

  switch (type) {
    case 'aes':
    case 'des':
    case '3des':
    case 'sm4':
      return normalizeSymmetricStep(out, index, type);
    case 'rsa':
      return normalizeRsaStep(out, index, type);
    case 'sm2':
      return normalizeSm2Step(out, index, type);
    case 'hash':
      return normalizeHashStep(out, index, type);
    case 'hmac':
      return normalizeHmacStep(out, index, type);
    case 'b64':
    case 'hex':
    case 'url':
      out.dir = readEnum(out, 'dir', CODEC_DIRS, 'decode', index, type);
      return out;
    case 'kdf':
      normalizeKdfParams(out, index, type, 'algo');
      return out;
    default:
      // 理论上不可达：type 已通过白名单校验。
      throw invalidStep(index, type, 'type 不受支持');
  }
}

/**
 * 校验并规范化步骤数组。
 *
 * 返回的是深拷贝的新数组：合法的未知字段会保留，已知字段会补齐默认值，
 * 枚举值统一为小写。任意一步非法都会抛出带“第 N 步”序号的中文 Error。
 *
 * @param {Array<object>} steps 步骤数组
 * @returns {Array<object>} 规范化后的步骤数组
 */
function validateSteps(steps) {
  if (!Array.isArray(steps)) {
    throw new Error('steps 必须是数组');
  }

  const out = [];
  for (let i = 0; i < steps.length; i++) {
    out.push(normalizeStep(steps[i], i));
  }
  return out;
}

/** 校验方案名称，返回 trim 后的名称。 */
function normalizeName(value, context) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${context}名称（name）必须是非空字符串`);
  }
  return value.trim();
}

/** 校验备注，默认空字符串。 */
function normalizeNote(value, context) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new Error(`${context}备注（note）必须是字符串`);
  }
  return value;
}

/** 校验输入/输出编码，默认 utf8；utf-8 作为 utf8 的别名。 */
function normalizeEncoding(value, field, fallback, context) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') {
    throw new Error(`${context}的 ${field} 必须是字符串`);
  }

  const normalized = value.trim().toLowerCase();
  const alias = normalized === 'utf-8' ? 'utf8' : normalized;
  if (!ENCODINGS.includes(alias)) {
    throw new Error(`${context}的 ${field} 非法："${value}"，仅支持 utf8 / base64 / hex`);
  }
  return alias;
}

/** 校验创建时间，缺省用当前时间。 */
function normalizeCreatedAt(value, context) {
  if (value === undefined || value === null || value === '') {
    return new Date().toISOString();
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${context}的 createdAt 必须是非空字符串`);
  }
  return value.trim();
}

/**
 * 校验并组装一个 version 2 方案对象。
 *
 * @param {object} fields 原始字段
 * @param {string} context 错误信息里的上下文，例如“方案”“第 1 个方案”
 * @returns {object} 规范化后的方案
 */
function buildScheme(fields, context) {
  return {
    version: CURRENT_VERSION,
    name: normalizeName(fields.name, context),
    createdAt: normalizeCreatedAt(fields.createdAt, context),
    note: normalizeNote(fields.note, context),
    inputEnc: normalizeEncoding(fields.inputEnc, 'inputEnc', 'utf8', context),
    outputEnc: normalizeEncoding(fields.outputEnc, 'outputEnc', 'utf8', context),
    steps: validateSteps(fields.steps),
  };
}

/** 校验并迁移单个方案对象（version 1 或 2，缺少 version 视为旧格式）。 */
function migrateScheme(obj, context) {
  if (!isPlainObject(obj)) {
    throw new Error(`${context}必须是对象`);
  }

  const version = obj.version;
  if (version !== undefined && version !== null) {
    if (!Number.isInteger(version) || (version !== 1 && version !== CURRENT_VERSION)) {
      throw new Error(
        `${context}的 version 不受支持：${String(version)}，仅支持 1（旧版）或 ${CURRENT_VERSION}`,
      );
    }
  }

  return buildScheme(
    {
      name: obj.name,
      createdAt: obj.createdAt,
      note: obj.note,
      inputEnc: obj.inputEnc,
      outputEnc: obj.outputEnc,
      steps: obj.steps,
    },
    context,
  );
}

/** 读取导入包声明的版本；缺失视为当前版本。 */
function readDeclaredVersion(value, context) {
  if (value === undefined || value === null) return CURRENT_VERSION;
  if (!Number.isInteger(value) || (value !== 1 && value !== CURRENT_VERSION)) {
    throw new Error(
      `${context}的 version 不受支持：${String(value)}，仅支持 1（旧版）或 ${CURRENT_VERSION}`,
    );
  }
  return value;
}

/** 解析 JSON 文本，失败时抛出中文错误。 */
function parseJson(jsonText, what) {
  if (typeof jsonText !== 'string') {
    throw new Error(`${what} JSON 必须是字符串`);
  }
  if (jsonText.trim() === '') {
    throw new Error(`${what} JSON 不能为空`);
  }

  try {
    return JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`${what} JSON 解析失败：${err && err.message ? err.message : '格式错误'}`);
  }
}

/** 规范化方案列表，错误信息带“第 N 个方案”。 */
function normalizeSchemeList(list, context) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    try {
      out.push(migrateScheme(list[i], `${context}第 ${i + 1} 个方案`));
    } catch (err) {
      throw new Error(`${context}第 ${i + 1} 个方案无效：${err.message}`);
    }
  }
  return out;
}

/**
 * 创建方案。
 *
 * @param {{
 *   name: string,
 *   inputEnc?: string,
 *   outputEnc?: string,
 *   steps: Array<object>,
 *   note?: string,
 *   createdAt?: string,
 * }} options
 * @returns {{
 *   version: 2, name: string, createdAt: string, note: string,
 *   inputEnc: string, outputEnc: string, steps: Array<object>
 * }}
 */
function createScheme(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('createScheme 需要一个配置对象');
  }

  return buildScheme(
    {
      name: options.name,
      createdAt: options.createdAt,
      note: options.note === undefined ? '' : options.note,
      inputEnc: options.inputEnc,
      outputEnc: options.outputEnc,
      steps: options.steps,
    },
    '方案',
  );
}

/**
 * 序列化为美化 JSON 文本（含 version，末尾带换行）。
 *
 * 传入 version 1 的旧对象时会自动迁移为 version 2。
 *
 * @param {object} scheme 方案对象
 * @returns {string}
 */
function serialize(scheme) {
  const normalized = migrateScheme(scheme, '方案');
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

/**
 * 解析方案 JSON。
 *
 * 支持 version 2 方案与 version 1 旧格式 { name, steps }（迁移到 2）。
 * 校验失败时抛出中文 Error，并带有具体的步骤序号。
 *
 * @param {string} jsonText
 * @returns {object} version 2 方案
 */
function parse(jsonText) {
  const parsed = parseJson(jsonText, '方案');

  if (Array.isArray(parsed)) {
    throw new Error('方案 JSON 是数组，请改用 fromImportBundle 导入方案列表');
  }
  if (!isPlainObject(parsed)) {
    throw new Error('方案 JSON 必须是对象');
  }
  if (Array.isArray(parsed.schemes)) {
    throw new Error('检测到方案导入包（含 schemes 数组），请改用 fromImportBundle 解析');
  }

  return migrateScheme(parsed, '方案');
}

/** 规范化合并时的现有列表：非法或空按空数组处理，非法条目跳过，同名去重。 */
function normalizeExistingList(existingList) {
  let raw = existingList;
  if (isPlainObject(raw) && Array.isArray(raw.schemes)) raw = raw.schemes;
  if (!Array.isArray(raw)) return [];

  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let scheme;
    try {
      scheme = migrateScheme(item, '现有方案');
    } catch (err) {
      // 单个旧数据损坏不应让整个列表不可用。
      continue;
    }
    if (seen.has(scheme.name)) continue;
    seen.add(scheme.name);
    out.push(scheme);
  }
  return out;
}

/** 规范化待合并的 incoming：单个方案、方案数组或导入包。 */
function normalizeIncoming(incoming) {
  if (Array.isArray(incoming)) {
    return normalizeSchemeList(incoming, '待合并');
  }
  if (isPlainObject(incoming) && Array.isArray(incoming.schemes)) {
    return normalizeSchemeList(incoming.schemes, '待合并');
  }
  if (isPlainObject(incoming)) {
    return [migrateScheme(incoming, '待合并方案')];
  }
  throw new Error('incoming 必须是方案对象、方案数组或 { version, schemes } 导入包');
}

/**
 * 按 name 合并方案列表。
 *
 * 规则：
 *  - 同名方案用 incoming 替换，但保留原方案的 createdAt；
 *  - 新名称追加到列表末尾；
 *  - existingList 为空或非法时按空列表处理（损坏的条目会被跳过）；
 *  - 不修改传入的对象/数组。
 *
 * @param {Array<object>|null|undefined} existingList 现有方案列表
 * @param {object|Array<object>} incoming 待合并方案
 * @returns {{ list: Array<object>, added: number, replaced: number }}
 */
function merge(existingList, incoming) {
  const list = normalizeExistingList(existingList);
  const incomingList = normalizeIncoming(incoming);

  const indexByName = new Map();
  for (let i = 0; i < list.length; i++) {
    indexByName.set(list[i].name, i);
  }

  let added = 0;
  let replaced = 0;

  for (const scheme of incomingList) {
    const index = indexByName.get(scheme.name);
    if (index === undefined) {
      indexByName.set(scheme.name, list.length);
      list.push(scheme);
      added++;
    } else {
      list[index] = { ...scheme, createdAt: list[index].createdAt };
      replaced++;
    }
  }

  return { list, added, replaced };
}

/**
 * 导出方案包 JSON。
 *
 * 结构为 { version: 2, schemes: [...] }，方案会先校验/规范化。
 * 为保持输出确定，不写入导出时间等易变字段。
 *
 * @param {Array<object>|object} schemes 方案数组（也允许单个方案对象）
 * @returns {string}
 */
function toExportBundle(schemes) {
  let list;
  if (Array.isArray(schemes)) {
    list = schemes;
  } else if (isPlainObject(schemes)) {
    list = [schemes];
  } else {
    throw new Error('schemes 必须是方案数组或单个方案对象');
  }

  const normalized = normalizeSchemeList(list, '导出包');
  return `${JSON.stringify({ version: CURRENT_VERSION, schemes: normalized }, null, 2)}\n`;
}

/**
 * 解析导入包 JSON。
 *
 * 支持三种输入形式：
 *  1. 单个方案对象；
 *  2. 方案数组；
 *  3. { version, schemes } 导入包。
 *
 * 返回的 schemes 始终是迁移后的 version 2 方案；version 为导入包声明的版本
 * （单方案对象与数组没有包版本，返回 CURRENT_VERSION）。
 *
 * @param {string} jsonText
 * @returns {{ schemes: Array<object>, version: number }}
 */
function fromImportBundle(jsonText) {
  const parsed = parseJson(jsonText, '导入包');

  if (Array.isArray(parsed)) {
    return {
      schemes: normalizeSchemeList(parsed, '导入包'),
      version: CURRENT_VERSION,
    };
  }

  if (!isPlainObject(parsed)) {
    throw new Error('导入包 JSON 必须是对象、方案数组或 { version, schemes }');
  }

  if (Object.hasOwn(parsed, 'schemes')) {
    if (!Array.isArray(parsed.schemes)) {
      throw new Error('导入包的 schemes 必须是方案数组');
    }
    return {
      schemes: normalizeSchemeList(parsed.schemes, '导入包'),
      version: readDeclaredVersion(parsed.version, '导入包'),
    };
  }

  return {
    schemes: [migrateScheme(parsed, '导入方案')],
    version: CURRENT_VERSION,
  };
}

module.exports = {
  CURRENT_VERSION,
  validateSteps,
  createScheme,
  serialize,
  parse,
  merge,
  toExportBundle,
  fromImportBundle,
};
