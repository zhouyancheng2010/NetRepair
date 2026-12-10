'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const tasks = require('../app/tasks.js');

// 每个用例前清空（取消残留运行中任务后清理），保证用例相互独立
function reset() {
  for (const task of tasks.list()) tasks.cancel(task.id);
  tasks.clearFinished();
}

test('create：返回运行中任务，字段齐全且 id 唯一递增', (t) => {
  reset();
  t.after(reset);
  const before = Date.now();
  const first = tasks.create('capture', '抓包分析');

  assert.equal(first.type, 'capture');
  assert.equal(first.label, '抓包分析');
  assert.equal(first.state, 'running');
  assert.equal(typeof first.id, 'string');
  assert.match(first.id, /^task-\d+-\d+$/);
  assert.equal(Number.isNaN(Date.parse(first.startedAt)), false);
  assert.ok(Date.parse(first.startedAt) >= before - 1000);
  assert.ok(Date.parse(first.startedAt) <= Date.now() + 1000);

  const ids = [first.id];
  for (let i = 0; i < 5; i += 1) ids.push(tasks.create('crypto').id);
  assert.equal(new Set(ids).size, 6, 'id 不能重复');
  const seqs = ids.map((id) => Number(id.split('-').pop()));
  assert.deepEqual(seqs, seqs.slice().sort((a, b) => a - b), '序号递增');

  // 未给 label 时用 type 兜底
  const noLabel = tasks.create('scan');
  assert.equal(noLabel.label, 'scan');
});

test('create：类型为空时抛中文 TypeError', () => {
  assert.throws(() => tasks.create(''), /任务类型不能为空/);
  assert.throws(() => tasks.create('   '), /任务类型不能为空/);
  assert.throws(() => tasks.create(undefined), TypeError);
});

test('update：仅运行中任务可更新，进度限 0~100，未知 id 返回 null', (t) => {
  reset();
  t.after(reset);
  const task = tasks.create('capture', '抓包');

  const updated = tasks.update(task.id, { progress: 42.5, message: '已抓取 10 个请求' });
  assert.equal(updated.progress, 42.5);
  assert.equal(updated.message, '已抓取 10 个请求');
  assert.equal(updated.state, 'running');
  assert.equal(updated.id, task.id);

  assert.equal(tasks.update(task.id, { progress: 150 }).progress, 100);
  assert.equal(tasks.update(task.id, { progress: -20 }).progress, 0);
  // 非数字忽略，保留上一次值
  assert.equal(tasks.update(task.id, { progress: 'abc' }).progress, 0);
  // 未提供的字段不变
  assert.equal(tasks.update(task.id, { progress: 30 }).message, '已抓取 10 个请求');

  assert.equal(tasks.update('不存在', { progress: 1 }), null);
  assert.equal(tasks.update(null), null);
});

test('finish：成功与失败两种结局，完成后不可再更新', (t) => {
  reset();
  t.after(reset);
  const task = tasks.create('capture', '抓包');

  const done = tasks.finish(task.id, { ok: true, result: { count: 12 } });
  assert.equal(done.state, 'done');
  assert.equal(done.progress, 100);
  assert.deepEqual(done.result, { count: 12 });
  assert.equal(Number.isNaN(Date.parse(done.finishedAt)), false);
  assert.equal(tasks.update(task.id, { progress: 10 }), null);
  assert.equal(tasks.finish(task.id), null);

  const failedTask = tasks.create('crypto', '解密');
  const failed = tasks.finish(failedTask.id, { ok: false });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.result, null);
  assert.equal(failed.error, '任务执行失败');
  assert.equal(tasks.finish('不存在'), null);
});

test('fail：写入中文错误信息，空错误用默认文案', (t) => {
  reset();
  t.after(reset);
  const first = tasks.create('capture', '抓包');
  const failed = tasks.fail(first.id, new Error('网卡不可用'));
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, '网卡不可用');
  assert.equal(failed.result, null);
  assert.equal(Number.isNaN(Date.parse(failed.finishedAt)), false);

  const second = tasks.create('capture', '抓包');
  assert.equal(tasks.fail(second.id, '').error, '任务执行失败');
  assert.equal(tasks.fail('不存在', 'x'), null);
});

test('cancel / isCancelled：标记取消，重复取消与未知 id 返回 false', (t) => {
  reset();
  t.after(reset);
  const task = tasks.create('capture', '抓包');
  assert.equal(tasks.isCancelled(task.id), false);

  assert.equal(tasks.cancel(task.id), true);
  assert.equal(tasks.isCancelled(task.id), true);
  assert.equal(tasks.cancel(task.id), false);
  assert.equal(tasks.update(task.id, { progress: 50 }), null);
  assert.equal(tasks.finish(task.id), null);
  assert.equal(tasks.fail(task.id, 'x'), null);

  const snapshot = tasks.list().find((item) => item.id === task.id);
  assert.equal(snapshot.state, 'cancelled');
  assert.equal(Number.isNaN(Date.parse(snapshot.finishedAt)), false);

  assert.equal(tasks.cancel('不存在'), false);
  assert.equal(tasks.isCancelled('不存在'), false);
  assert.equal(tasks.isCancelled(null), false);

  // 已完成任务不能再取消
  const doneTask = tasks.create('crypto', '解密');
  tasks.finish(doneTask.id);
  assert.equal(tasks.cancel(doneTask.id), false);
});

test('list：按创建时间倒序，返回快照不影响内部状态', (t) => {
  reset();
  t.after(reset);
  const created = [];
  for (let i = 0; i < 4; i += 1) created.push(tasks.create('capture', `任务${i}`));

  const listed = tasks.list();
  assert.equal(listed.length, 4);
  assert.deepEqual(listed.map((item) => item.id), created.map((item) => item.id).reverse());
  const times = listed.map((item) => Date.parse(item.startedAt));
  assert.deepEqual(times, times.slice().sort((a, b) => b - a), '开始时间倒序');

  listed[0].state = 'done';
  listed[0].label = '被篡改';
  const again = tasks.list();
  assert.equal(again[0].state, 'running');
  assert.equal(again[0].label, created[3].label);
});

test('clearFinished：只清理终态任务并返回数量', (t) => {
  reset();
  t.after(reset);
  const running = tasks.create('capture', '运行中');
  const done = tasks.create('capture', '成功');
  const failed = tasks.create('capture', '失败');
  const cancelled = tasks.create('capture', '取消');

  tasks.finish(done.id);
  tasks.fail(failed.id, '磁盘已满');
  tasks.cancel(cancelled.id);

  assert.equal(tasks.clearFinished(), 3);
  const left = tasks.list();
  assert.deepEqual(left.map((item) => item.id), [running.id]);
  assert.equal(tasks.clearFinished(), 0);
});
