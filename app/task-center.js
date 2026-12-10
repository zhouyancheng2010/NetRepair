'use strict';

// 任务中心界面辅助内核（CommonJS，纯函数，零第三方依赖，不接触 DOM）。
//
// 只负责把 app/tasks.js 的任务快照转换成界面直接可用的结构化数据与
// HTML 片段，便于渲染层与单元测试复用：
//   - buildViewModel：统计 + 逐行展示字段
//   - renderRowsHtml：<tr> 片段（默认做 HTML 转义）
//   - summarize：一句话汇总文本
//   - canCancel：是否允许取消
//   - sortTasks：按任意字段倒序排序，不修改入参
//
// 约定：入参不是数组时一律返回空结果，绝不抛错，避免界面因脏数据白屏。

/** 已知任务状态对应的中文文案。 */
const STATE_TEXT = Object.freeze({
  running: '进行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
});

/** 未知状态的兜底文案。 */
const UNKNOWN_STATE_TEXT = '未知';

/** sortTasks 未显式指定字段时使用的排序字段。 */
const DEFAULT_SORT_BY = 'startedAt';

/** 纯数字字符串（用于把 '42'、'3.5' 之类的字段按数值比较）。 */
const NUMERIC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** 形如 2024-01-02、2024/01/02、2024-01-02T03:04:05 的字符串按时间比较。 */
const DATE_LIKE_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ].*)?$/;

/** HTML 转义表：覆盖 & < > " ' 五个字符。 */
const HTML_ESCAPES = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
});

/**
 * 判断是否为可用作任务的对象（排除 null、数组等）。
 * @param {*} value 待判断值
 * @returns {boolean}
 */
function isTaskObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 归一化任务对象：非对象一律当作空任务，保证后续取值不抛错。
 * @param {*} value 原始任务
 * @returns {object} 任务对象或空对象
 */
function toTaskObject(value) {
  return isTaskObject(value) ? value : {};
}

/**
 * 安全转字符串：null / undefined 转空串，其余走 String。
 * @param {*} value 原始值
 * @returns {string}
 */
function toText(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

/**
 * 解析时间值。
 * @param {*} value Date、毫秒时间戳或可被 Date.parse 解析的字符串
 * @returns {number|null} 毫秒时间戳；无法解析时返回 null
 */
function toTime(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    const time = Date.parse(text);
    return Number.isNaN(time) ? null : time;
  }
  return null;
}

/**
 * 秒数格式化为 '12s' / '3m05s'（不足一分钟只显示秒，超过一分钟秒补零到两位）。
 * @param {number} totalSeconds 非负整数秒
 * @returns {string}
 */
function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}m${rest < 10 ? '0' : ''}${rest}s`;
}

/**
 * 计算任务的耗时文案：已结束用 finishedAt，运行中用调用时刻。
 * @param {object} task 任务对象
 * @param {number} now 当前毫秒时间戳
 * @returns {string} 例如 '12s'、'3m05s'；startedAt 非法时返回空串
 */
function computeElapsedText(task, now) {
  const started = toTime(task.startedAt);
  if (started === null) return '';

  const finished = toTime(task.finishedAt);
  const end = finished === null ? now : finished;
  const seconds = Math.floor((end - started) / 1000);
  if (!Number.isFinite(seconds)) return '0s';
  return formatDuration(seconds);
}

/**
 * 进度归一化：非法值按 0 处理，合法值夹到 [0, 100]，保留两位小数。
 * @param {*} value 原始进度
 * @returns {number}
 */
function normalizeProgress(value) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round(num * 100) / 100;
  return Math.max(0, Math.min(100, rounded));
}

/**
 * 状态对应的中文文案。
 * @param {string} state 原始状态
 * @returns {string}
 */
function stateTextOf(state) {
  const key = typeof state === 'string' ? state.trim().toLowerCase() : '';
  if (Object.prototype.hasOwnProperty.call(STATE_TEXT, key)) return STATE_TEXT[key];
  return UNKNOWN_STATE_TEXT;
}

/**
 * 构建任务中心视图模型。
 * @param {Array} tasks 任务快照数组（非数组按空数组处理）
 * @returns {{total:number,running:number,done:number,failed:number,cancelled:number,rows:Array}}
 */
function buildViewModel(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const now = Date.now();
  const counts = { running: 0, done: 0, failed: 0, cancelled: 0 };
  const rows = list.map((raw) => {
    const task = toTaskObject(raw);
    const state = typeof task.state === 'string' ? task.state.trim() : '';
    const stateKey = state.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(counts, stateKey)) counts[stateKey] += 1;

    return {
      id: toText(task.id),
      label: toText(task.label),
      type: toText(task.type),
      state,
      stateText: stateTextOf(state),
      progress: normalizeProgress(task.progress),
      elapsedText: computeElapsedText(task, now),
      message: toText(task.message),
      // 失败原因单独保留（面板优先显示 message，没有时回落到 error）
      error: toText(task.error),
      // 只有拿到子进程句柄的任务才允许取消（提权阶段取消不了就不显示按钮）
      cancellable: task.cancellable === true,
    };
  });

  return {
    total: rows.length,
    running: counts.running,
    done: counts.done,
    failed: counts.failed,
    cancelled: counts.cancelled,
    rows,
  };
}

/**
 * HTML 转义（单次扫描，避免二次转义）。
 * @param {*} value 原始值
 * @returns {string}
 */
function escapeHtml(value) {
  return toText(value).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

/**
 * 渲染任务表格行片段。
 * @param {Array} tasks 任务快照数组（非数组返回空串）
 * @param {{escape?: boolean}} [options] escape 默认 true；显式 false 时原样输出
 * @returns {string} 若干 <tr>...</tr> 拼接成的 HTML 片段
 */
function renderRowsHtml(tasks, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const shouldEscape = opts.escape !== false;
  const encode = shouldEscape ? escapeHtml : toText;
  const view = buildViewModel(tasks);

  return view.rows
    .map((row) => {
      const id = encode(row.id);
      const state = encode(row.state);
      const progress = row.progress;
      return (
        `<tr data-id="${id}" data-state="${state}">` +
        `<td data-field="label">${encode(row.label)}</td>` +
        `<td data-field="type">${encode(row.type)}</td>` +
        `<td data-field="state">${encode(row.stateText)}</td>` +
        `<td data-field="progress"><progress max="100" value="${progress}">${progress}%</progress></td>` +
        `<td data-field="elapsed">${encode(row.elapsedText)}</td>` +
        `<td data-field="message">${encode(row.message)}</td>` +
        `</tr>`
      );
    })
    .join('');
}

/**
 * 生成汇总文案。
 * 只列出数量大于 0 的状态，顺序固定为：进行中、已完成、失败、已取消。
 * @param {Array} tasks 任务快照数组
 * @returns {string} 例如 '共 3 个任务：1 进行中，2 已完成'
 */
function summarize(tasks) {
  const view = buildViewModel(tasks);
  const parts = [];
  if (view.running > 0) parts.push(`${view.running} 进行中`);
  if (view.done > 0) parts.push(`${view.done} 已完成`);
  if (view.failed > 0) parts.push(`${view.failed} 失败`);
  if (view.cancelled > 0) parts.push(`${view.cancelled} 已取消`);

  const head = `共 ${view.total} 个任务`;
  return parts.length > 0 ? `${head}：${parts.join('，')}` : head;
}

/**
 * 是否允许取消该任务：仅 running 状态可取消。
 * @param {*} task 任务对象
 * @returns {boolean}
 */
function canCancel(task) {
  if (!isTaskObject(task)) return false;
  if (typeof task.state !== 'string') return false;
  return task.state.trim().toLowerCase() === 'running';
}

/**
 * 把任务字段归一化为可比较的键。
 * 数字按数值、时间字段/日期串按时间戳、其余按字符串；空值返回 null。
 * @param {object} task 任务对象
 * @param {string} field 排序字段
 * @returns {number|string|null}
 */
function sortKeyOf(task, field) {
  if (!isTaskObject(task)) return null;
  const value = task[field];
  if (value === null || value === undefined) return null;

  if (value instanceof Date) return toTime(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;

  const text = value.trim();
  if (text === '') return null;
  if (NUMERIC_RE.test(text)) {
    const num = Number(text);
    return Number.isFinite(num) ? num : null;
  }

  const isTimeField = /At$/.test(field) || DATE_LIKE_RE.test(text);
  if (isTimeField) {
    const time = toTime(text);
    if (time !== null) return time;
  }

  return text;
}

/**
 * 按指定字段倒序排序任务（不修改入参，返回新数组）。
 * 空值恒定排在最后；键相等时保持入参中的原始相对顺序。
 * @param {Array} tasks 任务快照数组
 * @param {string} [by='startedAt'] 排序字段
 * @returns {Array} 新数组
 */
function sortTasks(tasks, by) {
  if (!Array.isArray(tasks)) return [];
  const field = typeof by === 'string' && by.trim() !== '' ? by.trim() : DEFAULT_SORT_BY;

  const decorated = tasks.map((task, index) => ({
    task,
    index,
    key: sortKeyOf(task, field),
  }));

  decorated.sort((left, right) => {
    const leftMissing = left.key === null;
    const rightMissing = right.key === null;
    if (leftMissing && rightMissing) return left.index - right.index;
    if (leftMissing) return 1;
    if (rightMissing) return -1;

    let compared;
    if (typeof left.key === 'number' && typeof right.key === 'number') {
      compared = left.key - right.key;
    } else {
      compared = String(left.key).localeCompare(String(right.key), 'zh');
    }
    if (compared !== 0) return compared > 0 ? -1 : 1;
    return left.index - right.index;
  });

  return decorated.map((item) => item.task);
}

module.exports = {
  buildViewModel,
  renderRowsHtml,
  summarize,
  canCancel,
  sortTasks,
};
