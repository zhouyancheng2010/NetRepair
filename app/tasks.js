'use strict';

// 任务中心内核：内存态任务表。单线程 Node 下所有读写都在单个同步函数内完成，
// 不存在并发窗口；返回给调用方的一律是快照副本，避免外部篡改内部状态。
const FAILED_TEXT = '任务执行失败';
const FINISHED_STATES = new Set(['done', 'failed', 'cancelled']);

const tasks = new Map();
let seq = 0;

function snapshot(task) {
  return { ...task };
}

function errorText(error) {
  if (error instanceof Error) return error.message || FAILED_TEXT;
  const text = error == null ? '' : String(error).trim();
  return text || FAILED_TEXT;
}

/**
 * 新建任务。
 * @param {string} type 任务类型，如 'capture'
 * @param {string} [label] 展示名称，缺省用 type
 * @returns {{id:string,type:string,label:string,state:string,startedAt:string}}
 */
function create(type, label) {
  const kind = typeof type === 'string' ? type.trim() : '';
  if (!kind) throw new TypeError('任务类型不能为空');
  const name = typeof label === 'string' && label.trim() ? label.trim() : kind;

  seq += 1;
  const startedAt = new Date().toISOString();
  const id = `task-${Date.now()}-${seq}`;
  const task = {
    id,
    type: kind,
    label: name,
    state: 'running',
    startedAt,
    progress: 0,
    message: '',
    finishedAt: null,
    result: null,
    error: null,
    cancellable: false,
  };
  tasks.set(id, task);
  return snapshot(task);
}

// 仅运行中的任务可更新；进度限 0~100，非数字忽略
function update(id, patch) {
  const task = tasks.get(id);
  if (!task || task.state !== 'running') return null;
  if (!patch || typeof patch !== 'object') return null;
  if (patch.progress !== undefined) {
    const value = Number(patch.progress);
    if (Number.isFinite(value)) {
      task.progress = Math.max(0, Math.min(100, Math.round(value * 100) / 100));
    }
  }
  if (patch.message !== undefined) task.message = String(patch.message);
  return snapshot(task);
}

/**
 * 结束任务。ok 缺省为 true，对应 state 'done'；ok === false 时 state 'failed'。
 * 已结束或已取消的任务不再变更，返回 null。
 */
function finish(id, options) {
  const task = tasks.get(id);
  if (!task || task.state !== 'running') return null;
  const input = options && typeof options === 'object' ? options : {};
  const ok = input.ok !== false;

  task.state = ok ? 'done' : 'failed';
  task.finishedAt = new Date().toISOString();
  task.result = ok ? (input.result === undefined ? null : input.result) : null;
  if (ok) task.progress = 100;
  else task.error = task.error || FAILED_TEXT;
  return snapshot(task);
}

function fail(id, error) {
  const task = tasks.get(id);
  if (!task || task.state !== 'running') return null;
  task.state = 'failed';
  task.finishedAt = new Date().toISOString();
  task.error = errorText(error);
  task.result = null;
  return snapshot(task);
}

// 标记取消；未知 id 或已结束的任务返回 false
function cancel(id) {
  const task = tasks.get(id);
  if (!task || task.state !== 'running') return false;
  task.state = 'cancelled';
  task.finishedAt = new Date().toISOString();
  if (!task.message) task.message = '任务已取消';
  return true;
}

function isCancelled(id) {
  const task = tasks.get(id);
  return Boolean(task && task.state === 'cancelled');
}

/**
 * 标记任务是否真的可取消（只有拿到子进程句柄的任务才能）。
 * 界面据此决定要不要显示“取消”按钮，避免“点了取消但实际还在跑”。
 * @param {string} id 任务 id
 * @param {boolean} on 是否可取消
 * @returns {object|null} 快照；任务不存在时返回 null
 */
function setCancellable(id, on) {
  const task = tasks.get(id);
  if (!task) return null;
  task.cancellable = !!on;
  return snapshot(task);
}

// 按开始时间倒序；Map 保持插入顺序，倒序即为后建任务在前
function list() {
  return Array.from(tasks.values())
    .reverse()
    .map(snapshot);
}

// 清理已完成/失败/已取消的任务，返回清理数量
function clearFinished() {
  let removed = 0;
  for (const [id, task] of tasks) {
    if (FINISHED_STATES.has(task.state)) {
      tasks.delete(id);
      removed += 1;
    }
  }
  return removed;
}

/**
 * 只保留最近 limit 条终态任务（运行中的任务一律保留）。
 * 终态任务按创建顺序排列，先删最旧的。limit 非法时按 20 处理。
 * @param {number} [limit=20] 保留条数
 * @returns {number} 移除数量
 */
function prune(limit) {
  const num = Number(limit);
  const max = Number.isFinite(num) ? Math.max(0, Math.floor(num)) : 20;
  const finished = [];
  for (const [id, task] of tasks) {
    if (FINISHED_STATES.has(task.state)) finished.push(id);
  }
  const extra = finished.length - max;
  let removed = 0;
  for (let i = 0; i < extra; i += 1) {
    tasks.delete(finished[i]);
    removed += 1;
  }
  return removed;
}

module.exports = {
  create,
  update,
  finish,
  fail,
  cancel,
  isCancelled,
  setCancellable,
  list,
  clearFinished,
  prune,
};
