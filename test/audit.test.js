'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const audit = require('../app/audit.js');

const ORIGINAL = {
  SAFECENTER_AUDIT_DIR: process.env.SAFECENTER_AUDIT_DIR,
  APPDATA: process.env.APPDATA,
};

function pad2(value) {
  return String(value).padStart(2, '0');
}

function monthKey(date) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}`;
}

function restoreEnv(name) {
  if (ORIGINAL[name] === undefined) delete process.env[name];
  else process.env[name] = ORIGINAL[name];
}

function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safecenter-audit-'));
  const dir = path.join(root, 'audit');
  if (options.createDir !== false) fs.mkdirSync(dir, { recursive: true });
  process.env.SAFECENTER_AUDIT_DIR = dir;
  // 同时隔离 APPDATA，确保测试不会落到真实目录
  process.env.APPDATA = path.join(root, 'fake-appdata');
  t.after(() => {
    restoreEnv('SAFECENTER_AUDIT_DIR');
    restoreEnv('APPDATA');
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, dir };
}

function readLines(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim());
}

test('log：自动建目录并追加写入当月 JSONL，字段齐全', (t) => {
  const { dir } = setup(t, { createDir: false });
  const before = Date.now();
  const first = audit.log({
    action: '结束进程',
    target: '1234',
    result: 'ok',
    detail: '已结束',
    user: '测试员',
  });

  assert.equal(first.ok, true);
  assert.equal(path.dirname(first.file), dir);
  assert.equal(path.basename(first.file), `audit-${monthKey(new Date())}.jsonl`);
  assert.equal(fs.existsSync(dir), true);

  const second = audit.log({
    action: '启动服务',
    target: 'Spooler',
    result: 'fail',
    detail: '拒绝访问',
    user: '张三',
  });
  assert.equal(second.ok, true);
  assert.equal(second.file, first.file);

  const lines = readLines(first.file);
  assert.equal(lines.length, 2);

  const entry = JSON.parse(lines[0]);
  assert.equal(entry.action, '结束进程');
  assert.equal(entry.target, '1234');
  assert.equal(entry.result, 'ok');
  assert.equal(entry.detail, '已结束');
  assert.equal(entry.user, '测试员');
  for (const key of ['ts', 'action', 'target', 'result', 'detail', 'user']) {
    assert.ok(Object.hasOwn(entry, key), `缺少字段 ${key}`);
  }
  const ts = Date.parse(entry.ts);
  assert.ok(ts >= before && ts <= Date.now(), 'ts 应为当前时间的 ISO 字符串');

  const failed = JSON.parse(lines[1]);
  assert.equal(failed.action, '启动服务');
  assert.equal(failed.result, 'fail');
});

test('log：非法事件与不可写目录返回 ok:false 且不抛错', (t) => {
  const { root } = setup(t);

  const badEvent = audit.log(null);
  assert.equal(badEvent.ok, false);
  assert.match(badEvent.error, /审计事件/);

  const badResult = audit.log({ action: '测试', result: 'maybe' });
  assert.equal(badResult.ok, false);
  assert.match(badResult.error, /result/);

  const blocked = path.join(root, 'blocked');
  fs.writeFileSync(blocked, 'x', 'utf8');
  process.env.SAFECENTER_AUDIT_DIR = blocked;

  let failed;
  assert.doesNotThrow(() => {
    failed = audit.log({ action: '测试', target: 'x', result: 'ok' });
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /写入审计日志失败/);
});

test('query：读取当月与上月，按 ts 过滤并倒序', (t) => {
  const { dir } = setup(t);
  const now = new Date();
  const currentFile = path.join(dir, `audit-${monthKey(now)}.jsonl`);

  const currentBase = new Date(now.getFullYear(), now.getMonth(), 10, 8, 0, 0).getTime();
  const rows = [
    { ts: new Date(currentBase).toISOString(), action: '最早', target: 't0', result: 'ok', detail: '', user: '' },
    { ts: new Date(currentBase + 60_000).toISOString(), action: '中间', target: 't1', result: 'ok', detail: '', user: '' },
    { ts: new Date(currentBase + 120_000).toISOString(), action: '最新', target: 't2', result: 'fail', detail: '', user: '' },
  ];
  fs.writeFileSync(
    currentFile,
    rows.map((row) => JSON.stringify(row)).join('\n') + '\n这不是 JSON\n',
    'utf8',
  );

  const previousDate = new Date(now.getFullYear(), now.getMonth() - 1, 15, 12, 0, 0);
  const previousFile = path.join(dir, `audit-${monthKey(previousDate)}.jsonl`);
  fs.writeFileSync(
    previousFile,
    JSON.stringify({
      ts: previousDate.toISOString(),
      action: '上月',
      target: 'old',
      result: 'ok',
      detail: '',
      user: '',
    }) + '\n',
    'utf8',
  );

  const olderDate = new Date(now.getFullYear(), now.getMonth() - 2, 15, 12, 0, 0);
  fs.writeFileSync(
    path.join(dir, `audit-${monthKey(olderDate)}.jsonl`),
    JSON.stringify({
      ts: olderDate.toISOString(),
      action: '更早月份',
      target: 'older',
      result: 'ok',
      detail: '',
      user: '',
    }) + '\n',
    'utf8',
  );

  const all = audit.query();
  assert.deepEqual(all.map((entry) => entry.action), ['最新', '中间', '最早', '上月']);
  const times = all.map((entry) => Date.parse(entry.ts));
  for (let i = 1; i < times.length; i += 1) {
    assert.ok(times[i - 1] >= times[i], '结果应按 ts 倒序');
  }

  const filtered = audit.query({
    from: new Date(currentBase + 30_000).toISOString(),
    to: new Date(currentBase + 90_000).toISOString(),
  });
  assert.deepEqual(filtered.map((entry) => entry.action), ['中间']);

  assert.deepEqual(audit.query({ limit: 2 }).map((entry) => entry.action), ['最新', '中间']);
  assert.deepEqual(audit.query({ from: '非法时间' }), []);
  assert.deepEqual(audit.query({ from: '2026-12-02T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' }), []);
});

test('query：目录不存在时返回空数组', (t) => {
  setup(t);
  process.env.SAFECENTER_AUDIT_DIR = path.join(os.tmpdir(), `safecenter-missing-${Date.now()}`);
  assert.deepEqual(audit.query(), []);
});

test('exportTo：导出为合法 JSON 数组，失败返回 ok:false', (t) => {
  const { root, dir } = setup(t);
  audit.log({ action: '导出测试', target: 'a', result: 'ok', detail: 'd', user: 'u' });

  const previousDate = new Date();
  previousDate.setMonth(previousDate.getMonth() - 1);
  const previousFile = path.join(dir, `audit-${monthKey(previousDate)}.jsonl`);
  fs.writeFileSync(
    previousFile,
    JSON.stringify({
      ts: previousDate.toISOString(),
      action: '上月记录',
      target: 'b',
      result: 'fail',
      detail: '',
      user: '',
    }) + '\n',
    'utf8',
  );

  const out = path.join(root, 'export', 'audit-export.json');
  const result = audit.exportTo(out);
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.equal(result.file, path.resolve(out));
  assert.equal(fs.existsSync(out), true);

  const exported = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(Array.isArray(exported), true);
  assert.equal(exported.length, 2);
  assert.equal(exported[0].action, '导出测试');
  assert.equal(exported[1].action, '上月记录');

  const bad = audit.exportTo('');
  assert.equal(bad.ok, false);
  assert.equal(bad.count, 0);
  assert.match(bad.error, /导出审计日志失败/);

  const badTarget = audit.exportTo(root);
  assert.equal(badTarget.ok, false);
  assert.match(badTarget.error, /导出审计日志失败/);
});

test('log：单文件超过 20MB 自动切到 -2 分片', (t) => {
  const { dir } = setup(t);
  const month = monthKey(new Date());
  const baseFile = path.join(dir, `audit-${month}.jsonl`);
  fs.writeFileSync(baseFile, '', 'utf8');
  fs.truncateSync(baseFile, 20 * 1024 * 1024 + 1);

  const first = audit.log({ action: '大文件', target: 'x', result: 'ok', detail: '', user: '' });
  assert.equal(first.ok, true);
  assert.equal(path.basename(first.file), `audit-${month}-2.jsonl`);
  assert.equal(fs.statSync(baseFile).size, 20 * 1024 * 1024 + 1);

  const second = audit.log({ action: '续写', target: 'y', result: 'ok', detail: '', user: '' });
  assert.equal(second.file, first.file);
  assert.equal(readLines(first.file).length, 2);
});
