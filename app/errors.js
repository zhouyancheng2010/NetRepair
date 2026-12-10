'use strict';

// 统一错误码体系（CommonJS，无第三方依赖）。
//
// 目标：把 PS_NO_RESULT、BACKEND_FAILED、win32:87 这类内部标识与
// PowerShell 原样报错，统一映射为「中文提示 + 错误码 + 处理建议」，
// 前端只需展示 toUserMessage() 的结果，日志里仍保留原始 detail。
//
// 错误码分段：
//   E1xxx  系统命令引擎（PowerShell）相关
//   E2xxx  后台服务 / 子进程相关
//   E3xxx  权限、文件、参数等本地资源相关
//   E4xxx  网络相关
//   E5xxx  升级与完整性校验相关
//   E9999  未知错误（兜底）

/** 允许的严重级别。 */
const LEVELS = Object.freeze(['P0', 'P1', 'P2']);

/** 构造一条只读的错误码定义。 */
function define(code, level, message, hint) {
  return Object.freeze({ code, level, message, hint });
}

/** 错误码总表：键为稳定的内部名称，值为用户可读的定义。 */
const CODES = Object.freeze({
  PS_NO_RESULT: define(
    'E1001',
    'P1',
    '系统命令执行后没有返回结果，操作未完成',
    '请重试一次；若反复出现，请在“诊断”页导出日志后反馈',
  ),
  PS_TIMEOUT: define(
    'E1002',
    'P1',
    '系统命令等待超时，未能及时完成',
    '请稍后重试；同时检查系统是否繁忙或被安全软件拦截',
  ),
  BACKEND_FAILED: define(
    'E2001',
    'P1',
    '后台服务执行失败，本次操作未完成',
    '请重启软件后重试；如仍失败，请导出日志反馈',
  ),
  BACKEND_TIMEOUT: define(
    'E2002',
    'P1',
    '后台服务响应超时，本次操作未完成',
    '请稍后重试；若持续超时，请重启电脑后再试',
  ),
  PERMISSION_DENIED: define(
    'E3001',
    'P1',
    '权限不足，操作被系统拒绝',
    '请以管理员身份重新运行软件，并确认安全软件未拦截',
  ),
  NOT_FOUND: define(
    'E3002',
    'P2',
    '未找到目标文件或项目',
    '请确认路径或名称是否正确后重试',
  ),
  ALREADY_EXISTS: define(
    'E3003',
    'P2',
    '目标已存在，无法重复创建',
    '请更换名称，或先删除已有目标后再试',
  ),
  INVALID_INPUT: define(
    'E3004',
    'P2',
    '输入内容不合法，操作已取消',
    '请检查填写的内容或参数格式后重试',
  ),
  NETWORK_UNREACHABLE: define(
    'E4001',
    'P1',
    '网络连接不可用',
    '请检查网络、代理或防火墙设置后重试',
  ),
  UPDATE_HASH_MISMATCH: define(
    'E5001',
    'P0',
    '升级包完整性校验未通过，已停止安装',
    '请重新下载升级包；如仍失败，请联系技术支持',
  ),
  UNKNOWN: define(
    'E9999',
    'P2',
    '操作失败，原因暂无法识别',
    '请重试；若问题持续，请在“诊断”页导出日志反馈',
  ),
});

const UNKNOWN_NAME = 'UNKNOWN';
const UNKNOWN_CODE = CODES[UNKNOWN_NAME].code;

/** 错误码 -> 名称 的反查表。 */
const NAME_BY_CODE = (() => {
  const map = new Map();
  for (const [name, def] of Object.entries(CODES)) map.set(def.code, name);
  return map;
})();

/** 内部名称或错误码是否在总表内。 */
function knownName(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (!key) return null;
  if (Object.hasOwn(CODES, key)) return key;
  if (NAME_BY_CODE.has(key)) return NAME_BY_CODE.get(key);
  return null;
}

/**
 * 名称 -> 错误码。
 * 未知名称回退到 UNKNOWN 的 code；同时兼容直接传入 E1001 形式的错误码。
 * @param {string} name
 * @returns {string}
 */
function codeOf(name) {
  const key = knownName(name);
  return key ? CODES[key].code : UNKNOWN_CODE;
}

/**
 * 生成结构化错误对象，供 IPC 返回值与日志使用。
 * @param {string} name CODES 中的键；未知名称回退 UNKNOWN
 * @param {*} [detail] 原始细节（只进日志，绝不进入用户提示）
 * @returns {{code: string, level: string, message: string, hint: string, detail: *}}
 */
function makeError(name, detail) {
  const key = knownName(name) || UNKNOWN_NAME;
  const def = CODES[key];
  return {
    code: def.code,
    level: def.level,
    message: def.message,
    hint: def.hint,
    detail: detail === undefined || detail === null ? '' : detail,
  };
}

/** 把任意值安全地转成用于分类的文本（对象只取已知字段）。 */
function textOf(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return String(value.message || '');
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}

/** 汇总用于文本分类的输入。 */
function collectText(err) {
  if (typeof err === 'string') return err;
  if (err instanceof Error) {
    return [textOf(err.code), textOf(err.message)].filter(Boolean).join(' ');
  }
  if (err && typeof err === 'object') {
    return ['code', 'error', 'name', 'message', 'detail', 'reason']
      .map((key) => textOf(err[key]))
      .filter(Boolean)
      .join(' ');
  }
  return textOf(err);
}

/** 对象上若已带 CODES 键名或错误码，直接采信，避免被 detail 文本带偏。 */
function directName(err) {
  if (!err || typeof err !== 'object') return null;
  for (const key of ['error', 'code', 'name']) {
    const found = knownName(err[key]);
    if (found) return found;
  }
  return null;
}

// 文本分类规则：自上而下，先命中者胜出。
// 说明：显式名称（如 {error:'ALREADY_EXISTS'}）在 directName 中已优先处理。
const RULES = Object.freeze([
  // 引擎未返回结果（PS_NO_RESULT）
  { name: 'PS_NO_RESULT', re: /NO_RESULT|未返回结果|无返回结果|没有返回结果/i },
  // 升级包完整性校验（SHA256 / 校验失败）
  {
    name: 'UPDATE_HASH_MISMATCH',
    re: /SHA[-_ ]?256|HASH_MISMATCH|哈希|校验(?:失败|未通过|不通过|不一致)|checksum|integrity/i,
  },
  // 目标已存在
  { name: 'ALREADY_EXISTS', re: /已存在|already\s+exists|EEXIST/i },
  // 目标不存在
  { name: 'NOT_FOUND', re: /不存在|未找到|找不到|not\s+found|ENOENT/i },
  // 超时
  { name: 'PS_TIMEOUT', re: /超时|timeout|timed\s*out/i },
  // 权限（含 win32:5 这类独立的 5）
  {
    name: 'PERMISSION_DENIED',
    re: /拒绝访问|权限|EPERM|EACCES|ACCESS_DENIED|access\s+is\s+denied|win32[:：]\s*5(?![0-9])|(?<![\w])5(?![\w])/i,
  },
  // 参数非法（含 win32:87 / INVALID_PARAMETER）
  {
    name: 'INVALID_INPUT',
    re: /INVALID_PARAMETER|INVALID_ARGUMENT|INVALID_INPUT|参数(?:无效|错误|不合法|缺失)|(?<![\w])87(?![\w])/i,
  },
  // 网络不可达
  {
    name: 'NETWORK_UNREACHABLE',
    re: /网络(?:连接)?(?:不可达|不通|不可用|异常|错误|失败)|无法连接|连接被拒绝|ECONNREFUSED|ECONNRESET|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ERR_(?:CONNECTION|NETWORK|INTERNET)|network\s+(?:is\s+)?unreachable|offline|断网/i,
  },
  // 后台服务失败（兜底放在最后，避免抢占更具体的分类）
  { name: 'BACKEND_FAILED', re: /BACKEND|后端|后台服务|引擎(?:进程)?(?:失败|退出|异常)|spawn\s+failed|子进程/i },
]);

/**
 * 从文本/对象推断最接近的错误码名称。
 * @param {*} err
 * @returns {string} CODES 的键，兜底为 UNKNOWN
 */
function classify(err) {
  const direct = directName(err);
  if (direct) return direct;

  const text = collectText(err);
  if (!text) return UNKNOWN_NAME;

  for (const rule of RULES) {
    if (rule.re.test(text)) return rule.name;
  }
  return UNKNOWN_NAME;
}

/**
 * 生成可直接展示给用户的一句话：中文提示（错误码 E1001）。
 * 内部错误文本、英文堆栈、原始 detail 一律不会出现在结果里。
 * @param {Error|string|{code?: string, error?: string, detail?: *}|*} err
 * @returns {string}
 */
function toUserMessage(err) {
  const def = CODES[classify(err)];
  return `${def.message}（错误码 ${def.code}）`;
}

module.exports = {
  CODES,
  LEVELS,
  codeOf,
  makeError,
  toUserMessage,
  classify,
};
