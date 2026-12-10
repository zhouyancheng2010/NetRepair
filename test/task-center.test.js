'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const taskCenter = require('../app/task-center.js');

/** 构造一个字段齐全的任务快照，测试内按需覆盖。 */
function makeTask(overrides) {
  return Object.assign(
    {
      id: 'task-1',
      label: '任务一',
      type: 'scan',
      state: 'running',
      startedAt: '2024-01-01T00:00:00.000Z',
      finishedAt: null,
      progress: 0,
      message: '',
      error: null,
    },
    overrides,
  );
}

test('buildViewModel：混合状态统计与行字段', () => {
  const tasks = [
    makeTask({
      id: 't1',
      label: '扫描系统',
      type: 'scan',
      state: 'running',
      progress: 42.5,
      message: '正在扫描',
    }),
    makeTask({
      id: 't2',
      label: '清理垃圾',
      type: 'clean',
      state: 'done',
      finishedAt: '2024-01-01T00:00:12.000Z',
      progress: 100,
    }),
    makeTask({
      id: 't3',
      label: '导出诊断',
      type: 'diagnose',
      state: 'done',
      finishedAt: '2024-01-01T00:03:05.000Z',
      progress: 100,
    }),
    makeTask({
      id: 't4',
      label: '修复网络',
      type: 'repair',
      state: 'failed',
      finishedAt: '2024-01-01T00:00:01.000Z',
      progress: 66,
      message: '权限不足',
      error: '权限不足',
    }),
    makeTask({
      id: 't5',
      label: '抓包分析',
      type: 'capture',
      state: 'cancelled',
      finishedAt: '2024-01-01T00:00:02.000Z',
      progress: 10,
      message: '任务已取消',
    }),
  ];
  const inputIds = tasks.map((task) => task.id);

  const view = taskCenter.buildViewModel(tasks);
  assert.equal(view.total, 5);
  assert.equal(view.running, 1);
  assert.equal(view.done, 2);
  assert.equal(view.failed, 1);
  assert.equal(view.cancelled, 1);
  assert.equal(view.rows.length, 5);
  assert.deepEqual(
    view.rows.map((row) => row.id),
    inputIds,
    '行顺序与入参一致',
  );

  assert.deepEqual(view.rows[0], {
    id: 't1',
    label: '扫描系统',
    type: 'scan',
    state: 'running',
    stateText: '进行中',
    progress: 42.5,
    elapsedText: view.rows[0].elapsedText,
    message: '正在扫描',
    error: '',
    cancellable: false,
  });
  assert.equal(view.rows[1].elapsedText, '12s');
  assert.equal(view.rows[2].elapsedText, '3m05s');
  assert.equal(view.rows[3].message, '权限不足');
  assert.equal(view.rows[3].stateText, '失败');
  assert.equal(view.rows[3].error, '权限不足');
  assert.equal(view.rows[4].stateText, '已取消');

  // 不修改入参
  assert.deepEqual(
    tasks.map((task) => task.id),
    inputIds,
  );
});

test('buildViewModel：stateText 四种状态及未知/大小写兼容', () => {
  const cases = [
    ['running', '进行中'],
    ['done', '已完成'],
    ['failed', '失败'],
    ['cancelled', '已取消'],
    ['RUNNING', '进行中'],
    [' unknown ', '未知'],
  ];
  for (const [state, expected] of cases) {
    const view = taskCenter.buildViewModel([makeTask({ state })]);
    assert.equal(view.rows[0].stateText, expected, `state=${state}`);
  }
  assert.equal(taskCenter.buildViewModel([makeTask({ state: undefined })]).rows[0].stateText, '未知');
});

test('buildViewModel：progress 归一化（缺省 0、夹取 0~100、保留两位小数）', () => {
  const view = taskCenter.buildViewModel([
    makeTask({ progress: -20 }),
    makeTask({ progress: 150 }),
    makeTask({ progress: '33.333' }),
    makeTask({ progress: 'abc' }),
    makeTask({ progress: undefined }),
  ]);
  assert.deepEqual(
    view.rows.map((row) => row.progress),
    [0, 100, 33.33, 0, 0],
  );
});

test('buildViewModel：elapsedText 秒/分、结束时间与 running 用 now', () => {
  const seconds = taskCenter.buildViewModel([
    makeTask({
      startedAt: '2024-01-01T00:00:00.000Z',
      finishedAt: '2024-01-01T00:00:12.000Z',
    }),
  ]);
  assert.equal(seconds.rows[0].elapsedText, '12s');

  const minutes = taskCenter.buildViewModel([
    makeTask({
      startedAt: '2024-01-01T00:00:00.000Z',
      finishedAt: '2024-01-01T00:03:05.000Z',
    }),
  ]);
  assert.equal(minutes.rows[0].elapsedText, '3m05s');

  // 超过一小时仍按分钟累计，保持 'XmYYs' 格式，不引入小时单位
  const long = taskCenter.buildViewModel([
    makeTask({
      startedAt: '2024-01-01T00:00:00.000Z',
      finishedAt: '2024-01-01T01:02:03.000Z',
    }),
  ]);
  assert.equal(long.rows[0].elapsedText, '62m03s');

  // 结束时间早于开始时间：夹到 0s；开始时间非法：空串
  assert.equal(
    taskCenter.buildViewModel([
      makeTask({
        startedAt: '2024-01-01T00:00:10.000Z',
        finishedAt: '2024-01-01T00:00:00.000Z',
      }),
    ]).rows[0].elapsedText,
    '0s',
  );
  assert.equal(
    taskCenter.buildViewModel([makeTask({ startedAt: 'not-a-date', finishedAt: null })]).rows[0]
      .elapsedText,
    '',
  );

  // 无 finishedAt 时使用当前时间
  const started = new Date(Date.now() - 5000).toISOString();
  const running = taskCenter.buildViewModel([
    makeTask({ state: 'running', startedAt: started, finishedAt: null }),
  ]);
  assert.match(running.rows[0].elapsedText, /^[4-7]s$/);
});

test('renderRowsHtml：默认转义 & < > " \'，含 <script> 注入', () => {
  const label = `<script>alert("x&y's")</script>`;
  const message = `<b>hi</b> & "q" 's'`;
  const html = taskCenter.renderRowsHtml([
    makeTask({ id: 't"1<2>', label, message, progress: 42.5 }),
  ]);

  assert.equal((html.match(/<tr /g) || []).length, 1);
  assert.ok(html.includes('<progress max="100" value="42.5">42.5%</progress>'));
  assert.ok(html.includes('data-id="t&quot;1&lt;2&gt;"'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&amp;y&#39;s&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;b&gt;hi&lt;/b&gt; &amp; &quot;q&quot; &#39;s&#39;'));
  assert.equal(html.includes('<script>'), false, '不得输出未转义的 script 标签');
  assert.equal(html.includes(`alert("x&y's")`), false, '不得输出未转义的原串');

  // 逐行拼接，且包含各展示列
  assert.ok(html.startsWith('<tr '));
  assert.ok(html.includes('data-field="label"'));
  assert.ok(html.includes('data-field="type"'));
  assert.ok(html.includes('data-field="state"'));
  assert.ok(html.includes('data-field="elapsed"'));
  assert.ok(html.includes('data-field="message"'));
  assert.ok(html.includes('进行中'));
});

test('renderRowsHtml：escape:false 时原样输出，非数组返回空串', () => {
  const html = taskCenter.renderRowsHtml([makeTask({ label: '<b>粗体</b>' })], { escape: false });
  assert.ok(html.includes('<b>粗体</b>'));
  assert.equal(taskCenter.renderRowsHtml(null), '');
  assert.equal(taskCenter.renderRowsHtml(undefined), '');
  assert.equal(taskCenter.renderRowsHtml('nope'), '');
  assert.equal(taskCenter.renderRowsHtml([]), '');
});

test('renderRowsHtml：多行任务生成多个 <tr>', () => {
  const html = taskCenter.renderRowsHtml([
    makeTask({ id: 'a', label: 'A' }),
    makeTask({ id: 'b', label: 'B', state: 'done', finishedAt: '2024-01-01T00:00:01.000Z' }),
  ]);
  assert.equal((html.match(/<tr /g) || []).length, 2);
  assert.equal((html.match(/<\/tr>/g) || []).length, 2);
});

test('summarize：仅列出非零状态，顺序固定', () => {
  const three = [
    makeTask({ state: 'running' }),
    makeTask({ state: 'done', finishedAt: '2024-01-01T00:00:01.000Z' }),
    makeTask({ state: 'done', finishedAt: '2024-01-01T00:00:02.000Z' }),
  ];
  assert.equal(taskCenter.summarize(three), '共 3 个任务：1 进行中，2 已完成');

  const all = [
    makeTask({ state: 'running' }),
    makeTask({ state: 'done', finishedAt: '2024-01-01T00:00:01.000Z' }),
    makeTask({ state: 'failed', finishedAt: '2024-01-01T00:00:02.000Z' }),
    makeTask({ state: 'cancelled', finishedAt: '2024-01-01T00:00:03.000Z' }),
  ];
  assert.equal(taskCenter.summarize(all), '共 4 个任务：1 进行中，1 已完成，1 失败，1 已取消');

  assert.equal(taskCenter.summarize([]), '共 0 个任务');
  assert.equal(taskCenter.summarize([makeTask({ state: 'weird' })]), '共 1 个任务');
  assert.equal(taskCenter.summarize(null), '共 0 个任务');
  assert.equal(taskCenter.summarize(undefined), '共 0 个任务');
});

test('canCancel：仅 running 返回 true', () => {
  assert.equal(taskCenter.canCancel(makeTask({ state: 'running' })), true);
  assert.equal(taskCenter.canCancel(makeTask({ state: ' Running ' })), true);
  assert.equal(taskCenter.canCancel(makeTask({ state: 'done', finishedAt: '2024-01-01T00:00:01.000Z' })), false);
  assert.equal(taskCenter.canCancel(makeTask({ state: 'failed' })), false);
  assert.equal(taskCenter.canCancel(makeTask({ state: 'cancelled' })), false);
  assert.equal(taskCenter.canCancel(null), false);
  assert.equal(taskCenter.canCancel(undefined), false);
  assert.equal(taskCenter.canCancel({}), false);
  assert.equal(taskCenter.canCancel({ state: 123 }), false);
});

test('sortTasks：按 startedAt 倒序，空值排最后且不修改入参', () => {
  const tasks = [
    makeTask({ id: 'old', startedAt: '2024-01-01T00:00:01.000Z' }),
    makeTask({ id: 'newest', startedAt: '2024-01-01T00:03:00.000Z' }),
    makeTask({ id: 'middle', startedAt: '2024-01-01T00:00:02.000Z' }),
    makeTask({ id: 'missing', startedAt: null }),
  ];
  const snapshot = tasks.map((task) => task.id);

  const sorted = taskCenter.sortTasks(tasks);
  assert.deepEqual(
    sorted.map((task) => task.id),
    ['newest', 'middle', 'old', 'missing'],
  );
  assert.notEqual(sorted, tasks, '返回新数组');
  assert.deepEqual(
    tasks.map((task) => task.id),
    snapshot,
    '入参顺序不变',
  );

  // Date 实例也可参与排序
  const dated = [
    makeTask({ id: 'a', startedAt: new Date('2024-01-01T00:00:01.000Z') }),
    makeTask({ id: 'b', startedAt: new Date('2024-01-01T00:00:05.000Z') }),
  ];
  assert.deepEqual(
    taskCenter.sortTasks(dated).map((task) => task.id),
    ['b', 'a'],
  );
});

test('sortTasks：支持其他字段、稳定排序、非法输入返回空数组', () => {
  const byProgress = [
    makeTask({ id: 'low', progress: 10 }),
    makeTask({ id: 'high', progress: 90 }),
    makeTask({ id: 'mid', progress: 50 }),
  ];
  assert.deepEqual(
    taskCenter.sortTasks(byProgress, 'progress').map((task) => task.id),
    ['high', 'mid', 'low'],
  );

  // 相同键保持入参相对顺序
  const ties = [
    makeTask({ id: 'first', progress: 50 }),
    makeTask({ id: 'second', progress: 50 }),
    makeTask({ id: 'third', progress: 50 }),
  ];
  assert.deepEqual(
    taskCenter.sortTasks(ties, 'progress').map((task) => task.id),
    ['first', 'second', 'third'],
  );

  // by 非法时回退 startedAt
  const fallback = [
    makeTask({ id: 'old', startedAt: '2024-01-01T00:00:01.000Z' }),
    makeTask({ id: 'new', startedAt: '2024-01-01T00:00:09.000Z' }),
  ];
  assert.deepEqual(
    taskCenter.sortTasks(fallback, '   ').map((task) => task.id),
    ['new', 'old'],
  );

  assert.deepEqual(taskCenter.sortTasks(null), []);
  assert.deepEqual(taskCenter.sortTasks(undefined), []);
  assert.deepEqual(taskCenter.sortTasks('nope'), []);
  assert.deepEqual(taskCenter.sortTasks([]), []);
});

test('非数组输入：所有入口返回空结果且不抛错', () => {
  const expectedView = {
    total: 0,
    running: 0,
    done: 0,
    failed: 0,
    cancelled: 0,
    rows: [],
  };
  for (const bad of [null, undefined, 'tasks', 42, {}, true]) {
    assert.deepEqual(taskCenter.buildViewModel(bad), expectedView);
    assert.equal(taskCenter.renderRowsHtml(bad), '');
    assert.equal(taskCenter.summarize(bad), '共 0 个任务');
    assert.deepEqual(taskCenter.sortTasks(bad), []);
  }

  // 数组中混入 null / 原始值时也不抛错，按空任务展示
  const view = taskCenter.buildViewModel([null, undefined, 42, 'x']);
  assert.equal(view.total, 4);
  assert.equal(view.rows.length, 4);
  for (const row of view.rows) {
    assert.equal(row.id, '');
    assert.equal(row.state, '');
    assert.equal(row.stateText, '未知');
    assert.equal(row.progress, 0);
    assert.equal(row.elapsedText, '');
  }
});
