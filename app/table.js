'use strict';

// 长列表排序 / 筛选 / 分页内核（CommonJS，纯函数，无第三方依赖，不接触 DOM）。
//
// 设计要点：
//   - 所有函数都不修改入参：排序与筛选都返回新数组，分页只做切片。
//   - 排序支持 auto 类型推断，空值与非法值恒定排在最后（无论升序还是降序）。
//   - 排序稳定：比较结果相等时保持入参中的原始相对顺序。
//   - 出错一律抛出中文 TypeError，便于界面直接展示。

/** 未显式指定 pageSize 时使用的默认每页条数。 */
const DEFAULT_PAGE_SIZE = 10;

/** 界面上可选的每页条数档位（升序）。 */
const PAGE_SIZE_CHOICES = Object.freeze([10, 20, 50, 100]);

/** 允许的排序类型。 */
const SORT_TYPES = Object.freeze(['auto', 'number', 'string', 'date']);

/** 纯数字字符串：排除 ''、' 12 '（先 trim）、'1e'、'Infinity'、'0x10' 等。 */
const NUMERIC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** 日期字符串至少应包含 '-' 或 '/'，避免把 '12'、'2024' 误判成日期。 */
const DATE_SEPARATOR_RE = /[-/]/;

/** 判断是否为空值：null / undefined / 纯空白字符串。 */
function isBlank(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  return false;
}

/**
 * 转成可比较的数字。
 * @param {*} value 原始值
 * @returns {number|null} 合法数字；无法转换时返回 null
 */
function toNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!NUMERIC_RE.test(text)) return null;
    const num = Number(text);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

/**
 * 转成可比较的时间戳（毫秒）。
 * @param {*} value Date 实例或可被 Date.parse 解析的字符串
 * @returns {number|null} 合法时间戳；无法解析时返回 null
 */
function toTime(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    const time = Date.parse(text);
    return Number.isNaN(time) ? null : time;
  }
  return null;
}

/** 判断单个值是否“像日期”：可解析，且字符串形式包含 '-' 或 '/'。 */
function isDateLike(value) {
  if (value instanceof Date) return toTime(value) !== null;
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text === '' || !DATE_SEPARATOR_RE.test(text)) return false;
  return toTime(text) !== null;
}

/**
 * 根据非空值样本推断排序类型。
 * 优先级：全为数字/纯数字字符串 → number；全为可解析日期且含 '-'/'/' → date；否则 string。
 * @param {Array} values 已剔除空值的样本
 * @returns {'number'|'string'|'date'}
 */
function inferType(values) {
  if (values.length === 0) return 'string';
  if (values.every((value) => toNumber(value) !== null)) return 'number';
  if (values.every((value) => isDateLike(value))) return 'date';
  return 'string';
}

/**
 * 把排序方向归一化为 'asc' | 'desc'。
 * 无法识别时按升序处理。
 * @param {*} value 方向值，如 'ASC'、'descending'
 * @returns {'asc'|'desc'}
 */
function parseSortDir(value) {
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'desc' || text === 'descending' || text === 'descend' || text === '-1') {
      return 'desc';
    }
    return 'asc';
  }
  if (value === -1) return 'desc';
  return 'asc';
}

/** 校验并构造取值函数；key 支持字符串或函数。 */
function createGetter(key) {
  if (typeof key === 'function') return key;
  if (typeof key !== 'string' || key.trim() === '') {
    throw new TypeError('sortRows: key 必须是非空字符串或取值函数');
  }
  const name = key.trim();
  return (row) => (row === null || row === undefined ? undefined : row[name]);
}

/**
 * 排序（不修改入参）。
 * @param {Array} rows 数据行
 * @param {string|Function} key 排序字段名或取值函数
 * @param {'asc'|'desc'} [dir='asc'] 排序方向
 * @param {{type?: 'auto'|'number'|'string'|'date'}} [options] 类型选项
 * @returns {Array} 排序后的新数组
 */
function sortRows(rows, key, dir = 'asc', options = {}) {
  if (!Array.isArray(rows)) {
    throw new TypeError('sortRows: rows 必须是数组');
  }
  const get = createGetter(key);
  const opts = options !== null && typeof options === 'object' ? options : {};
  const type = opts.type === undefined ? 'auto' : String(opts.type).trim().toLowerCase();
  if (!SORT_TYPES.includes(type)) {
    throw new TypeError(`sortRows: type 必须是 ${SORT_TYPES.join('/')} 之一`);
  }
  if (rows.length <= 1) return rows.slice();

  const order = parseSortDir(dir);
  const values = rows.map((row, index) => get(row, index));
  const actualType = type === 'auto'
    ? inferType(values.filter((value) => !isBlank(value)))
    : type;

  const entries = values.map((value, index) => {
    let sortKey;
    let invalid;
    if (actualType === 'number') {
      sortKey = toNumber(value);
      invalid = sortKey === null;
    } else if (actualType === 'date') {
      sortKey = toTime(value);
      invalid = sortKey === null;
    } else {
      invalid = isBlank(value);
      sortKey = invalid ? '' : String(value);
    }
    return { index, sortKey, invalid };
  });

  entries.sort((left, right) => {
    // 空值 / 非法值恒定最后，且彼此保持原始顺序。
    if (left.invalid || right.invalid) {
      if (left.invalid && right.invalid) return left.index - right.index;
      return left.invalid ? 1 : -1;
    }

    let result;
    if (actualType === 'string') {
      result = left.sortKey.localeCompare(right.sortKey, 'zh');
      if (result !== 0) result = result < 0 ? -1 : 1;
    } else {
      result = left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0;
    }

    // 相等时按原始下标升序，保证稳定排序（降序也不翻转相等项）。
    if (result === 0) return left.index - right.index;
    return order === 'desc' ? -result : result;
  });

  return entries.map((entry) => rows[entry.index]);
}

/** 归一化筛选字段列表：缺省 / 空数组表示“搜索所有字段”。 */
function normalizeKeys(keys) {
  if (keys === null || keys === undefined) return [];
  if (typeof keys === 'string') {
    const name = keys.trim();
    return name === '' ? [] : [name];
  }
  if (!Array.isArray(keys)) {
    throw new TypeError('filterRows: keys 必须是字符串或字符串数组');
  }
  const list = [];
  for (const key of keys) {
    if (typeof key !== 'string') {
      throw new TypeError('filterRows: keys 中的每一项都必须是字符串');
    }
    const name = key.trim();
    if (name !== '') list.push(name);
  }
  return list;
}

/** 单个值是否包含关键字（已转小写的 needle）。 */
function valueMatches(value, needle) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'object' && !(value instanceof Date)) {
    if (Array.isArray(value)) {
      return value.some((item) => valueMatches(item, needle));
    }
    return Object.keys(value).some((name) => valueMatches(value[name], needle));
  }
  return String(value).toLowerCase().includes(needle);
}

/**
 * 筛选（不区分大小写的包含匹配，不修改入参）。
 * query 为空（null / undefined / 纯空白）时返回全部数据的新副本。
 * keys 为空时匹配行的所有字段值。
 * @param {Array} rows 数据行
 * @param {*} query 关键字
 * @param {string|string[]} [keys] 参与匹配的字段
 * @returns {Array} 命中行组成的新数组
 */
function filterRows(rows, query, keys) {
  if (!Array.isArray(rows)) {
    throw new TypeError('filterRows: rows 必须是数组');
  }
  const fields = normalizeKeys(keys);
  const text = query === null || query === undefined ? '' : String(query).trim();
  if (text === '') return rows.slice();

  const needle = text.toLowerCase();
  return rows.filter((row) => {
    if (row === null || row === undefined) return false;
    if (fields.length === 0) {
      if (typeof row !== 'object') return valueMatches(row, needle);
      return Object.keys(row).some((name) => valueMatches(row[name], needle));
    }
    return fields.some((name) => valueMatches(row[name], needle));
  });
}

/** 转为 >= 1 的整数，非法时使用兜底值。 */
function toPositiveInt(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const int = Math.floor(num);
  return int >= 1 ? int : fallback;
}

/**
 * 分页（不修改入参）。
 * 页码越界会被夹到 [1, pages]；空数据时 pages = 0、page = 1、from = to = 0。
 * @param {Array} rows 数据行
 * @param {number} page 目标页码（从 1 开始，越界自动夹取）
 * @param {number} pageSize 每页条数（非法时按 10 处理）
 * @returns {{items: Array, page: number, pages: number, total: number, from: number, to: number}}
 */
function paginate(rows, page, pageSize) {
  if (!Array.isArray(rows)) {
    throw new TypeError('paginate: rows 必须是数组');
  }
  const size = toPositiveInt(pageSize, DEFAULT_PAGE_SIZE);
  const total = rows.length;
  if (total === 0) {
    return { items: [], page: 1, pages: 0, total: 0, from: 0, to: 0 };
  }

  const pages = Math.ceil(total / size);
  const wanted = toPositiveInt(page, 1);
  const current = Math.min(Math.max(wanted, 1), pages);
  const start = (current - 1) * size;
  const items = rows.slice(start, start + size);

  return {
    items,
    page: current,
    pages,
    total,
    from: start + 1,
    to: start + items.length,
  };
}

/**
 * 返回可用的每页条数档位。
 * 取 [10, 20, 50, 100] 中 <= n 的项；一项都没有时至少返回 [10]。
 * @param {number} n 当前数据总条数
 * @returns {number[]} 档位（新数组）
 */
function pageSizeOptions(n) {
  const limit = Number(n);
  if (limit === Number.POSITIVE_INFINITY) return PAGE_SIZE_CHOICES.slice();
  const max = Number.isFinite(limit) ? Math.floor(limit) : 0;
  const options = PAGE_SIZE_CHOICES.filter((size) => size <= max);
  return options.length > 0 ? options : [PAGE_SIZE_CHOICES[0]];
}

module.exports = {
  sortRows,
  filterRows,
  paginate,
  pageSizeOptions,
  parseSortDir,
};
