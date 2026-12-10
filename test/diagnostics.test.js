'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const audit = require('../app/audit.js');
const { collectInfo, listLogFiles, writeSnapshot } = require('../app/diagnostics.js');

const ORIGINAL = {
  SAFECENTER_AUDIT_DIR: process.env.SAFECENTER_AUDIT_DIR,
  APPDATA: process.env.APPDATA,
};

function restoreEnv(name) {
  if (ORIGINAL[name] === undefined) delete process.env[name];
  else process.env[name] = ORIGINAL[name];
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safecenter-diagnostics-'));
  const auditDir = path.join(root, 'audit');
  const logDir = path.join(root, 'logs');
  fs.mkdirSync(auditDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  process.env.SAFECENTER_AUDIT_DIR = auditDir;
  // 隔离 APPDATA，避免读取真实用户目录
  process.env.APPDATA = path.join(root, 'fake-appdata');
  t.after(() => {
    restoreEnv('SAFECENTER_AUDIT_DIR');
    restoreEnv('APPDATA');
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, auditDir, logDir };
}

test('collectInfo：字段齐全且读取临时目录中的设置与日志', async (t) => {
  const { root, logDir } = setup(t);
  fs.writeFileSync(
    path.join(root, 'settings.json'),
    JSON.stringify({ autoScan: false, customFlag: '测试值' }),
    'utf8',
  );
  fs.writeFileSync(path.join(logDir, 'app.log'), 'x'.repeat(123), 'utf8');
  fs.writeFileSync(path.join(logDir, 'old.log'), '旧日志', 'utf8');
  fs.mkdirSync(path.join(logDir, 'nested'));

  audit.log({ action: '打开设置', target: 'settings', result: 'ok', detail: '', user: '测试员' });
  audit.log({ action: '清理垃圾', target: 'temp', result: 'fail', detail: '部分失败', user: '测试员' });

  const info = await collectInfo();
  const keys = [
    'time',
    'appVersion',
    'os',
    'psVersion',
    'cpus',
    'memoryMB',
    'diskFreeGB',
    'settings',
    'auditCount',
    'logs',
  ];
  for (const key of keys) assert.ok(Object.hasOwn(info, key), `缺少字段 ${key}`);

  assert.equal(Number.isNaN(Date.parse(info.time)), false);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'package.json'), 'utf8'));
  assert.equal(info.appVersion, pkg.version);

  assert.equal(typeof info.os, 'object');
  assert.equal(info.os.platform, process.platform);
  assert.equal(typeof info.os.release, 'string');
  assert.equal(typeof info.os.arch, 'string');
  assert.equal(typeof info.os.hostname, 'string');

  assert.equal(typeof info.psVersion, 'string');
  assert.ok(info.psVersion.length > 0);
  assert.ok(Number.isInteger(info.cpus) && info.cpus >= 1);
  assert.ok(typeof info.memoryMB === 'number' && info.memoryMB > 0);
  assert.ok(typeof info.diskFreeGB === 'number' && info.diskFreeGB >= 0);

  assert.equal(info.settings.autoScan, false);
  assert.equal(info.settings.customFlag, '测试值');
  assert.equal(typeof info.settings.showAdvanced, 'boolean');

  assert.equal(info.auditCount, 2);

  assert.equal(info.logs.length, 2);
  for (const log of info.logs) {
    assert.equal(typeof log.name, 'string');
    assert.equal(typeof log.size, 'number');
    assert.equal(Number.isNaN(Date.parse(log.mtime)), false);
  }
  assert.deepEqual(info.logs.map((log) => log.name).sort(), ['app.log', 'old.log']);
  const appLog = info.logs.find((log) => log.name === 'app.log');
  assert.equal(appLog.size, 123);
});

test('listLogFiles：仅列出普通文件，缺失目录返回空数组', (t) => {
  const { root, logDir } = setup(t);
  fs.writeFileSync(path.join(logDir, 'only.log'), 'abcdef', 'utf8');
  fs.mkdirSync(path.join(logDir, 'subdir'));
  fs.writeFileSync(path.join(root, 'outside.log'), 'x', 'utf8');

  const list = listLogFiles(logDir);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'only.log');
  assert.equal(list[0].size, 6);
  assert.equal(Number.isNaN(Date.parse(list[0].mtime)), false);

  assert.deepEqual(listLogFiles(path.join(root, 'missing')), []);
  assert.deepEqual(listLogFiles(''), []);
});

test('writeSnapshot：生成合法 JSON 并返回 info', async (t) => {
  const { root, logDir } = setup(t);
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ closeToTray: false }), 'utf8');
  fs.writeFileSync(path.join(logDir, 'app.log'), 'log', 'utf8');
  audit.log({ action: '快照测试', target: 'diag', result: 'ok', detail: '', user: '测试员' });

  const out = path.join(root, 'snapshots', 'diagnostics.json');
  const result = await writeSnapshot(out);

  assert.equal(result.ok, true);
  assert.equal(result.file, path.resolve(out));
  assert.equal(fs.existsSync(out), true);
  assert.ok(result.info && typeof result.info === 'object');

  const parsed = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(parsed, result.info);
  assert.equal(parsed.auditCount, 1);
  assert.equal(parsed.settings.closeToTray, false);
  assert.equal(parsed.logs.length, 1);
  assert.equal(parsed.logs[0].name, 'app.log');

  const empty = await writeSnapshot('');
  assert.equal(empty.ok, false);
  assert.match(empty.error, /诊断快照/);

  const blocked = path.join(root, 'blocked');
  fs.writeFileSync(blocked, 'x', 'utf8');
  const bad = await writeSnapshot(path.join(blocked, 'out.json'));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /诊断快照/);
});
