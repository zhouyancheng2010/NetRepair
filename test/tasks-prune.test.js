'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const tasks = require('../app/tasks.js');
const taskCenter = require('../app/task-center.js');

/** 新建并结束一个任务，返回快照。 */
function finishedTask(label, state) {
  const t = tasks.create('unit', label);
  if (state === 'cancelled') tasks.cancel(t.id);
  else if (state === 'failed') tasks.fail(t.id, '故意失败');
  else tasks.finish(t.id, { ok: true });
  return t;
}

test('prune：只保留最近 limit 条终态任务，最旧的先删', () => {
  tasks.clearFinished();
  for (let i = 0; i < 5; i += 1) finishedTask('任务' + i);

  assert.equal(tasks.list().length, 5);
  assert.equal(tasks.prune(2), 3);
  const left = tasks.list();
  assert.equal(left.length, 2);
  // list 按开始时间倒序：最新的在前
  assert.deepEqual(left.map((t) => t.label), ['任务4', '任务3']);
  tasks.clearFinished();
});

test('prune：运行中的任务一律保留，终态任务里超出的才删除', () => {
  tasks.clearFinished();
  const running = tasks.create('unit', '进行中');
  finishedTask('完成1');
  finishedTask('取消1', 'cancelled');
  finishedTask('失败1', 'failed');

  assert.equal(tasks.list().filter((t) => t.state === 'running').length, 1);
  assert.equal(tasks.prune(1), 2);

  const left = tasks.list();
  assert.equal(left.filter((t) => t.state === 'running').length, 1);
  assert.equal(left.filter((t) => t.state !== 'running').length, 1);

  tasks.cancel(running.id);
  tasks.clearFinished();
});

test('prune：未超出上限不删除；limit 非法时按 20 处理', () => {
  tasks.clearFinished();
  finishedTask('只有一条');
  assert.equal(tasks.prune(5), 0);

  for (let i = 0; i < 25; i += 1) finishedTask('批量' + i);
  // 1 + 25 = 26 条终态，非法 limit 回落 20 → 删除 6 条
  assert.equal(tasks.prune('abc'), 6);
  assert.equal(tasks.list().length, 20);

  // limit 为 0 时清空全部终态任务
  assert.equal(tasks.prune(0), 20);
  assert.equal(tasks.list().length, 0);
});

test('失败任务链路：fail 写入错误码，视图模型显示「失败」+ 说明（A4-05）', () => {
  tasks.clearFinished();
  const t = tasks.create('users-import', '导入用户与组');
  tasks.fail(t.id, 'PS_NO_RESULT（退出码 1）');

  const vm = taskCenter.buildViewModel(tasks.list());
  const row = vm.rows.filter((x) => x.id === t.id)[0];
  assert.ok(row, '视图模型里应能找到该任务');
  assert.equal(row.state, 'failed');
  assert.equal(row.stateText, '失败');
  assert.equal(row.error, 'PS_NO_RESULT（退出码 1）');
  assert.equal(row.message, '');
  assert.equal(vm.failed, 1);
  assert.match(taskCenter.summarize(tasks.list()), /1 失败/);

  // finish({ok:false}) 也应该走到“失败 + 说明”
  const t2 = tasks.create('smb-import', '导入共享权限');
  tasks.finish(t2.id, { ok: false });
  const row2 = taskCenter.buildViewModel(tasks.list()).rows.filter((x) => x.id === t2.id)[0];
  assert.equal(row2.stateText, '失败');
  assert.ok(row2.error, '失败任务必须有说明文案');

  tasks.clearFinished();
});

test('cancellable：默认不可取消，setCancellable 之后才对界面开放（取消按钮只给能杀进程的任务）', () => {
  tasks.clearFinished();
  const t = tasks.create('net-scan', '网络检测');
  assert.equal(t.cancellable, false, '刚创建的任务默认不可取消');
  assert.equal(taskCenter.buildViewModel(tasks.list()).rows[0].cancellable, false);

  const on = tasks.setCancellable(t.id, true);
  assert.equal(on.cancellable, true);
  assert.equal(taskCenter.buildViewModel(tasks.list()).rows[0].cancellable, true);

  // 提权阶段句柄拿不到 → 退回不可取消
  tasks.setCancellable(t.id, false);
  assert.equal(taskCenter.buildViewModel(tasks.list()).rows[0].cancellable, false);

  assert.equal(tasks.setCancellable('task-not-exist', true), null);
  tasks.cancel(t.id);
  tasks.clearFinished();
});

