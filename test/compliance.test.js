'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const compliance = require('../app/compliance.js');

const ORIGINAL = {
  SAFECENTER_CONSENT_FILE: process.env.SAFECENTER_CONSENT_FILE,
  APPDATA: process.env.APPDATA,
};

function restoreEnv(name) {
  if (ORIGINAL[name] === undefined) delete process.env[name];
  else process.env[name] = ORIGINAL[name];
}

// 每个用例独立目录：同时覆盖授权文件与 APPDATA，避免落到真实路径
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safecenter-consent-'));
  const file = path.join(root, 'consent.json');
  process.env.SAFECENTER_CONSENT_FILE = file;
  process.env.APPDATA = path.join(root, 'fake-appdata');
  t.after(() => {
    restoreEnv('SAFECENTER_CONSENT_FILE');
    restoreEnv('APPDATA');
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, file };
}

test('consentPath：默认 %APPDATA% 目录，可被环境变量覆盖', (t) => {
  const { root, file } = setup(t);
  assert.equal(compliance.consentPath(), file);

  process.env.APPDATA = path.join(root, '另一个appdata');
  delete process.env.SAFECENTER_CONSENT_FILE;
  assert.equal(compliance.consentPath(), path.join(root, '另一个appdata', 'safe-center', 'consent.json'));

  // 空/空白覆盖值视为未设置
  process.env.SAFECENTER_CONSENT_FILE = '   ';
  assert.equal(compliance.consentPath(), path.join(root, '另一个appdata', 'safe-center', 'consent.json'));

  // 未设置 APPDATA 时回落到用户目录
  delete process.env.APPDATA;
  assert.equal(
    compliance.consentPath(),
    path.join(os.homedir(), 'AppData', 'Roaming', 'safe-center', 'consent.json'),
  );
});

test('同意前：getConsent 为未授权，capture/crypto 均需授权', (t) => {
  setup(t);
  assert.deepEqual(compliance.getConsent(), {
    accepted: false,
    acceptedAt: null,
    version: null,
    scope: '',
  });
  assert.equal(compliance.requiresConsent('capture'), true);
  assert.equal(compliance.requiresConsent('crypto'), true);
  // 未知能力按 fail-closed 处理
  assert.equal(compliance.requiresConsent('unknown-feature'), true);
});

test('acceptConsent：默认范围写入并落盘，同意后两项能力解除拦截', (t) => {
  const { file } = setup(t);
  const before = Date.now();
  const result = compliance.acceptConsent({ version: '1.0' });

  assert.equal(result.ok, true);
  assert.equal(result.record.accepted, true);
  assert.equal(result.record.version, '1.0');
  assert.equal(result.record.scope, 'capture,crypto');
  assert.equal(Number.isNaN(Date.parse(result.record.acceptedAt)), false);
  const acceptedAt = Date.parse(result.record.acceptedAt);
  assert.ok(acceptedAt >= before - 1000 && acceptedAt <= Date.now() + 1000);

  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved, result.record);
  assert.deepEqual(compliance.getConsent(), result.record);

  assert.equal(compliance.requiresConsent('capture'), false);
  assert.equal(compliance.requiresConsent('crypto'), false);
  assert.equal(compliance.requiresConsent('unknown-feature'), true);
});

test('acceptConsent：父目录不存在时自动创建', (t) => {
  const { root } = setup(t);
  const nested = path.join(root, 'deep', 'dir', 'consent.json');
  process.env.SAFECENTER_CONSENT_FILE = nested;
  const result = compliance.acceptConsent({ version: '1.0', scope: 'capture' });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(nested), true);
  assert.equal(compliance.requiresConsent('capture'), false);
});

test('acceptConsent：再次同意覆盖旧记录，范围收窄后按新范围判断', (t) => {
  const { file } = setup(t);
  const first = compliance.acceptConsent({ version: '1.0', scope: 'capture,crypto' });
  assert.equal(first.ok, true);

  const second = compliance.acceptConsent({ version: '2.0', scope: 'capture' });
  assert.equal(second.ok, true);
  assert.equal(second.record.version, '2.0');
  assert.equal(second.record.scope, 'capture');
  assert.equal(compliance.getConsent().version, '2.0');
  assert.equal(compliance.getConsent().scope, 'capture');
  assert.equal(compliance.requiresConsent('capture'), false);
  assert.equal(compliance.requiresConsent('crypto'), true);

  // 单文件覆盖，不产生多份记录
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['consent.json']);
});

test('acceptConsent：范围归一化（数组、空格、重复、大小写）', (t) => {
  setup(t);
  const result = compliance.acceptConsent({ version: '1.0', scope: [' Capture ', 'crypto', 'crypto'] });
  assert.equal(result.ok, true);
  assert.equal(result.record.scope, 'capture,crypto');
  assert.equal(compliance.requiresConsent('CAPTURE'), false);
});

test('acceptConsent：参数非法时返回中文错误且不写文件', (t) => {
  const { file } = setup(t);
  const cases = [
    { options: { version: '   ' }, error: '授权版本号不能为空' },
    { options: { version: '1.0', scope: ' , , ' }, error: '授权范围不能为空' },
    { options: { version: '1.0', scope: '' }, error: '授权范围不能为空' },
    { options: null, error: '授权参数必须是对象' },
    { options: 'x', error: '授权参数必须是对象' },
  ];
  for (const item of cases) {
    const result = compliance.acceptConsent(item.options);
    assert.equal(result.ok, false, JSON.stringify(item.options));
    assert.equal(result.error, item.error);
    assert.equal(fs.existsSync(file), false);
    assert.equal(compliance.getConsent().accepted, false);
  }

  // 未传 version 时使用当前说明版本
  const fallback = compliance.acceptConsent({});
  assert.equal(fallback.ok, true);
  assert.equal(fallback.record.version, '1.0');
});

test('授权文件损坏或结构非法时按未授权处理，重新同意后恢复', (t) => {
  const { file } = setup(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const bad of ['{不是 JSON', 'null', '[]', '"accepted"']) {
    fs.writeFileSync(file, bad, 'utf8');
    assert.equal(compliance.getConsent().accepted, false, bad);
    assert.equal(compliance.requiresConsent('capture'), true, bad);
  }

  const result = compliance.acceptConsent({ version: '1.0' });
  assert.equal(result.ok, true);
  assert.equal(compliance.getConsent().accepted, true);
  assert.equal(compliance.getConsent().version, '1.0');
});

test('consentText：中文说明包含授权范围与合规约束', () => {
  const text = compliance.consentText();
  assert.equal(typeof text, 'string');
  assert.ok(text.length > 100);
  assert.match(text, /授权/);
  assert.match(text, /不得用于绕过认证/);
  assert.match(text, /脱敏/);
  assert.match(text, /capture/);
  assert.match(text, /crypto/);
  assert.match(text, /consent\.json/);
});

test('redact：只替换敏感字段并记录原始长度，不修改入参', () => {
  const input = {
    name: '测试方案',
    password: 'p@ssw0rd',
    key: 'k',
    privateKey: '-----BEGIN PRIVATE KEY-----',
    signature: 'sig',
    authTag: 'tag',
    nested: { level: 2, secretKeyName: '保留' },
  };
  const before = JSON.parse(JSON.stringify(input));

  const out = compliance.redact(input);

  assert.deepEqual(input, before, '入参不能被修改');
  assert.equal(out.name, '测试方案');
  assert.equal(out.password, '<已脱敏>');
  assert.equal(out.passwordOriginalLength, 8);
  assert.equal(out.key, '<已脱敏>');
  assert.equal(out.keyOriginalLength, 1);
  assert.equal(out.privateKeyOriginalLength, 27);
  assert.equal(out.signature, '<已脱敏>');
  assert.equal(out.authTag, '<已脱敏>');
  assert.equal(out.redacted, true);
  // 只做字段名精确匹配，不做子串匹配
  assert.equal(out.nested.secretKeyName, '保留');
  assert.equal(out.nested.level, 2);
  assert.equal(out.nested.redacted, undefined);
  assert.notEqual(out, input);
  assert.notEqual(out.nested, input.nested);
});

test('redact：深拷贝数组、嵌套对象、日期与缓冲区', () => {
  const when = new Date('2026-01-02T03:04:05.000Z');
  const input = {
    steps: [
      { algo: 'SM4', key: '0123456789abcdef', password: '', tags: ['a', 'b'] },
      { algo: 'SM2', authTag: 'abc' },
    ],
    meta: { when, raw: Buffer.from('abc'), flag: false, empty: null },
  };

  const out = compliance.redact(input);

  assert.notEqual(out, input);
  assert.notEqual(out.steps, input.steps);
  assert.notEqual(out.steps[0], input.steps[0]);
  assert.notEqual(out.steps[0].tags, input.steps[0].tags);
  assert.equal(out.steps[0].algo, 'SM4');
  assert.equal(out.steps[0].key, '<已脱敏>');
  assert.equal(out.steps[0].keyOriginalLength, 16);
  assert.equal(out.steps[0].password, '<已脱敏>');
  assert.equal(out.steps[0].passwordOriginalLength, 0);
  assert.equal(out.steps[1].authTag, '<已脱敏>');
  assert.equal(out.steps[1].authTagOriginalLength, 3);
  assert.equal(out.meta.flag, false);
  assert.equal(out.meta.empty, null);
  assert.equal(out.meta.when instanceof Date, true);
  assert.equal(out.meta.when.getTime(), when.getTime());
  assert.equal(Buffer.isBuffer(out.meta.raw), true);
  assert.equal(out.meta.raw.toString('utf8'), 'abc');
  assert.equal(input.steps[0].key, '0123456789abcdef', '原数组元素保持原值');
});

test('redact：字段名大小写不敏感，非对象原样返回，循环引用不抛', () => {
  const upper = compliance.redact({ Password: 'a1b2c3', AuthTag: 'zz', APIKey: 'keep' });
  assert.equal(upper.Password, '<已脱敏>');
  assert.equal(upper.PasswordOriginalLength, 6);
  assert.equal(upper.AuthTag, '<已脱敏>');
  assert.equal(upper.AuthTagOriginalLength, 2);
  // 不做驼峰/下划线互转，避免误伤普通字段
  assert.equal(upper.APIKey, 'keep');

  assert.equal(compliance.redact(null), null);
  assert.equal(compliance.redact(undefined), undefined);
  assert.equal(compliance.redact('text'), 'text');
  assert.equal(compliance.redact(7), 7);

  const cyclic = { name: '循环', password: 'secret' };
  cyclic.self = cyclic;
  const out = compliance.redact(cyclic);
  assert.equal(out.password, '<已脱敏>');
  assert.equal(out.self, out, '循环引用保持指向');
  assert.equal(out.name, '循环');
});
