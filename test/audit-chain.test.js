'use strict';

// 审计日志 HMAC 链（app/audit.js）：写入链、verify() 断链定位、兼容旧无 sig 行。
// 所有用例都在临时目录里跑，绝不碰真实的 %APPDATA%\safe-center\audit。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const audit = require('../app/audit.js');

const ZERO_SIG = '0'.repeat(64);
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safecenter-audit-chain-'));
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

function readKeyHex(dir) {
  return fs.readFileSync(path.join(dir, 'audit.key'), 'utf8').trim();
}

/**
 * 测试侧独立复算签名：固定字段顺序 action,target,result,detail,user,ts，
 * HMAC-SHA256(key, prev + JSON.stringify(payload))。不复用实现内部函数。
 */
function signHex(keyHex, prev, payload) {
  const canonical = {
    action: payload.action,
    target: payload.target,
    result: payload.result,
    detail: payload.detail,
    user: payload.user,
    ts: payload.ts,
  };
  return crypto.createHmac('sha256', Buffer.from(keyHex, 'hex'))
    .update(prev + JSON.stringify(canonical), 'utf8')
    .digest('hex');
}

function makeLine(keyHex, payload, prev) {
  const full = {
    action: payload.action,
    target: payload.target,
    result: payload.result,
    detail: payload.detail,
    user: payload.user,
    ts: payload.ts,
  };
  const sig = signHex(keyHex, prev, full);
  return {
    text: JSON.stringify({
      ts: full.ts,
      action: full.action,
      target: full.target,
      result: full.result,
      detail: full.detail,
      user: full.user,
      prev,
      sig,
    }),
    sig,
    prev,
  };
}

function basePayload(index, overrides = {}) {
  return {
    ts: new Date(Date.now() + index * 1000).toISOString(),
    action: `动作${index}`,
    target: `目标${index}`,
    result: 'ok',
    detail: `详情${index}`,
    user: '测试员',
    ...overrides,
  };
}

test('写入 3 条：链正确连续，verify 通过且 lastSig 等于末行 sig', (t) => {
  const { dir } = setup(t, { createDir: false });
  const first = audit.log({ action: '动作1', target: 't1', result: 'ok', detail: 'd1', user: 'u1' });
  const second = audit.log({ action: '动作2', target: 't2', result: 'fail', detail: 'd2', user: 'u2' });
  const third = audit.log({ action: '动作3', target: 't3', result: 'warn', detail: 'd3', user: 'u3' });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(third.ok, true);
  assert.equal(second.file, first.file);
  assert.equal(third.file, first.file);
  assert.equal(path.dirname(first.file), dir);

  const lines = readLines(first.file);
  assert.equal(lines.length, 3);

  const rows = lines.map((line) => JSON.parse(line));
  // 行结构：ts/action/target/result/detail/user/prev/sig
  for (const key of ['ts', 'action', 'target', 'result', 'detail', 'user', 'prev', 'sig']) {
    assert.ok(Object.hasOwn(rows[0], key), `缺少字段 ${key}`);
  }
  assert.equal(rows[0].prev, ZERO_SIG, '链首 prev 必须是 64 个 0');
  assert.equal(rows[1].prev, rows[0].sig);
  assert.equal(rows[2].prev, rows[1].sig);
  assert.match(rows[0].sig, /^[0-9a-f]{64}$/);

  // 独立复算：签名必须覆盖六个业务字段 + prev
  const keyHex = readKeyHex(dir);
  assert.match(keyHex, /^[0-9a-f]{64}$/, 'audit.key 应为 32 字节 hex');
  assert.equal(rows[2].sig, signHex(keyHex, rows[1].sig, rows[2]));

  const result = audit.verify();
  assert.equal(result.ok, true);
  assert.equal(result.files, 1);
  assert.equal(result.lines, 3);
  assert.equal(result.brokenAt, null);
  assert.equal(result.lastSig, rows[2].sig);
});

test('改中间一行 detail：verify 失败并定位到该行（sig-mismatch）', (t) => {
  const { dir } = setup(t);
  const written = audit.log({ action: '动作1', target: 't1', result: 'ok', detail: 'd1', user: 'u1' });
  audit.log({ action: '动作2', target: 't2', result: 'ok', detail: 'd2', user: 'u2' });
  audit.log({ action: '动作3', target: 't3', result: 'ok', detail: 'd3', user: 'u3' });

  const lines = readLines(written.file);
  const middle = JSON.parse(lines[1]);
  middle.detail = '被悄悄改过';
  lines[1] = JSON.stringify(middle);
  fs.writeFileSync(written.file, lines.join('\n') + '\n', 'utf8');

  const result = audit.verify();
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt.file, written.file);
  assert.equal(result.brokenAt.line, 2);
  assert.equal(result.brokenAt.reason, 'sig-mismatch');
  // 断链前只有第 1 行通过校验
  assert.equal(result.lines, 1);
  assert.equal(result.lastSig, JSON.parse(lines[0]).sig);
  assert.equal(result.files, 1);
  assert.ok(dir);
});

test('删掉中间一行：verify 失败（prev-mismatch）', (t) => {
  const { dir } = setup(t);
  const written = audit.log({ action: '动作1', target: 't1', result: 'ok', detail: 'd1', user: 'u1' });
  audit.log({ action: '动作2', target: 't2', result: 'ok', detail: 'd2', user: 'u2' });
  audit.log({ action: '动作3', target: 't3', result: 'ok', detail: 'd3', user: 'u3' });

  const lines = readLines(written.file);
  assert.equal(lines.length, 3);
  fs.writeFileSync(written.file, [lines[0], lines[2]].join('\n') + '\n', 'utf8');

  const result = audit.verify();
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt.file, written.file);
  assert.equal(result.brokenAt.line, 2);
  assert.equal(result.brokenAt.reason, 'prev-mismatch');
  assert.equal(result.lines, 1);
  assert.ok(dir);
});

test('追加伪造行（prev 正确、sig 乱写）：verify 失败', (t) => {
  setup(t);
  const written = audit.log({ action: '动作1', target: 't1', result: 'ok', detail: 'd1', user: 'u1' });
  audit.log({ action: '动作2', target: 't2', result: 'ok', detail: 'd2', user: 'u2' });
  audit.log({ action: '动作3', target: 't3', result: 'ok', detail: 'd3', user: 'u3' });

  const lines = readLines(written.file);
  const last = JSON.parse(lines[2]);
  const forged = {
    ts: new Date().toISOString(),
    action: '伪造动作',
    target: '伪造目标',
    result: 'ok',
    detail: '伪造详情',
    user: '攻击者',
    prev: last.sig, // prev 接得上，但拿不到密钥签不对
    sig: 'f'.repeat(64),
  };
  fs.appendFileSync(written.file, JSON.stringify(forged) + '\n', 'utf8');

  const result = audit.verify();
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt.file, written.file);
  assert.equal(result.brokenAt.line, 4);
  assert.equal(result.brokenAt.reason, 'sig-mismatch');
  assert.equal(result.lastSig, last.sig);
});

test('跨月文件（两个文件手写）：旧→新连续校验通过', (t) => {
  const { dir } = setup(t);
  // 先生成密钥：log 一条再清掉日志文件，只留 audit.key
  const seed = audit.log({ action: 'seed', target: 'x', result: 'ok', detail: '', user: '' });
  assert.equal(seed.ok, true);
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('audit-')) fs.rmSync(path.join(dir, name), { force: true });
  }
  const keyHex = readKeyHex(dir);

  const now = new Date();
  const previous = new Date(now.getFullYear(), now.getMonth() - 1, 15, 12, 0, 0);
  const firstFile = path.join(dir, `audit-${monthKey(previous)}.jsonl`);
  const secondFile = path.join(dir, `audit-${monthKey(now)}.jsonl`);

  const one = basePayload(1, { ts: previous.toISOString() });
  const two = basePayload(2, { ts: now.toISOString() });
  const lineOne = makeLine(keyHex, one, ZERO_SIG);
  const lineTwo = makeLine(keyHex, two, lineOne.sig);

  fs.writeFileSync(firstFile, lineOne.text + '\n', 'utf8');
  fs.writeFileSync(secondFile, lineTwo.text + '\n', 'utf8');

  const result = audit.verify();
  assert.equal(result.ok, true);
  assert.equal(result.files, 2);
  assert.equal(result.lines, 2);
  assert.equal(result.brokenAt, null);
  assert.equal(result.lastSig, lineTwo.sig);
});

test('跨月文件：新文件首行 prev 接不上旧文件末行 sig 时失败', (t) => {
  const { dir } = setup(t);
  audit.log({ action: 'seed', target: 'x', result: 'ok', detail: '', user: '' });
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('audit-')) fs.rmSync(path.join(dir, name), { force: true });
  }
  const keyHex = readKeyHex(dir);

  const now = new Date();
  const previous = new Date(now.getFullYear(), now.getMonth() - 1, 15, 12, 0, 0);
  const firstFile = path.join(dir, `audit-${monthKey(previous)}.jsonl`);
  const secondFile = path.join(dir, `audit-${monthKey(now)}.jsonl`);

  const one = makeLine(keyHex, basePayload(1, { ts: previous.toISOString() }), ZERO_SIG);
  // 故意把新文件首行的 prev 接成 0，而不是旧文件末行 sig
  const two = makeLine(keyHex, basePayload(2, { ts: now.toISOString() }), ZERO_SIG);

  fs.writeFileSync(firstFile, one.text + '\n', 'utf8');
  fs.writeFileSync(secondFile, two.text + '\n', 'utf8');

  const result = audit.verify();
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt.file, secondFile);
  assert.equal(result.brokenAt.line, 1);
  assert.equal(result.brokenAt.reason, 'prev-mismatch');
});

test('兼容：旧的无 sig/prev 行报 bad-line，不崩溃', (t) => {
  const { dir } = setup(t);
  const legacy = {
    ts: new Date().toISOString(),
    action: '旧版事件',
    target: 'legacy',
    result: 'ok',
    detail: '',
    user: '旧用户',
  };
  const file = path.join(dir, `audit-${monthKey(new Date())}.jsonl`);
  fs.writeFileSync(file, JSON.stringify(legacy) + '\n', 'utf8');
  // 旧行没有 sig 时密钥可能都还没生成，但这里先建好密钥，确保是"缺 sig"而不是 no-key
  audit.log({ action: '新事件', target: 'new', result: 'ok', detail: '', user: '' });

  const lines = readLines(file);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).prev, ZERO_SIG, '旧文件尾部无 sig 时链首回落到 0');
  assert.equal(JSON.parse(lines[1]).sig.length, 64);

  let result;
  assert.doesNotThrow(() => {
    result = audit.verify();
  });
  // 旧行（无 sig/prev）视为"启用签名前的历史"，跳过不校验；新行从 0 起链，所以整体通过
  assert.equal(result.ok, true);
  assert.equal(result.lines, 1);
  assert.equal(result.brokenAt, null);
  // query 仍能读到旧格式行，不受链校验影响
  assert.ok(audit.query().some((entry) => entry.action === '旧版事件'));
});

test('兼容：空目录 / 无签名行 → 通过并标记 unsigned（不报失败）', (t) => {
  const { dir } = setup(t);
  let result;
  assert.doesNotThrow(() => {
    result = audit.verify();
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'unsigned');
  assert.equal(result.brokenAt, null);
  assert.equal(typeof result.files, 'number');
  assert.equal(dir, path.resolve(process.env.SAFECENTER_AUDIT_DIR));

  // 目录完全不存在同样按"尚未启用签名"处理
  process.env.SAFECENTER_AUDIT_DIR = path.join(os.tmpdir(), `safecenter-audit-missing-${Date.now()}`);
  let missing;
  assert.doesNotThrow(() => {
    missing = audit.verify();
  });
  assert.equal(missing.ok, true);
  assert.equal(missing.reason, 'unsigned');
});

test('有签名行但密钥丢失 → verify 返回 no-key', (t) => {
  setup(t);
  audit.log({ action: '有签名的行', target: 'x', result: 'ok', detail: '', user: '' });
  const keyFile = path.join(process.env.SAFECENTER_AUDIT_DIR, 'audit.key');
  assert.ok(fs.existsSync(keyFile), '写入后应生成 audit.key');
  fs.unlinkSync(keyFile);
  const result = audit.verify();
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-key');
});

test('有关键但无日志文件：verify 通过，files/lines 为 0', (t) => {
  const { dir } = setup(t);
  // 手动放一个合法密钥，模拟"刚装好密钥、还没有审计记录"
  fs.writeFileSync(path.join(dir, 'audit.key'), crypto.randomBytes(32).toString('hex'), 'utf8');
  const result = audit.verify();
  assert.equal(result.ok, true);
  assert.equal(result.files, 0);
  assert.equal(result.lines, 0);
  assert.equal(result.brokenAt, null);
  assert.equal(result.lastSig, null);
});

test('容忍 CRLF 行尾与空行', (t) => {
  const { dir } = setup(t);
  const seed = audit.log({ action: 'seed', target: 'x', result: 'ok', detail: '', user: '' });
  assert.equal(seed.ok, true);
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('audit-')) fs.rmSync(path.join(dir, name), { force: true });
  }
  const keyHex = readKeyHex(dir);

  const file = path.join(dir, `audit-${monthKey(new Date())}.jsonl`);
  const one = makeLine(keyHex, basePayload(1), ZERO_SIG);
  const two = makeLine(keyHex, basePayload(2), one.sig);
  fs.writeFileSync(file, `\r\n${one.text}\r\n\r\n   \r\n${two.text}\r\n`, 'utf8');

  const result = audit.verify();
  assert.equal(result.ok, true);
  assert.equal(result.lines, 2);
  assert.equal(result.lastSig, two.sig);
});

test('密钥损坏：log() 重建并补记 audit-key-reset（result=warn）', (t) => {
  const { dir } = setup(t);
  const before = audit.log({ action: '动作1', target: 't1', result: 'ok', detail: 'd1', user: 'u1' });
  assert.equal(before.ok, true);
  const goodKey = readKeyHex(dir);

  fs.writeFileSync(path.join(dir, 'audit.key'), 'not-a-valid-key', 'utf8');

  const after = audit.log({ action: '动作2', target: 't2', result: 'ok', detail: 'd2', user: 'u2' });
  assert.equal(after.ok, true);

  const newKey = readKeyHex(dir);
  assert.match(newKey, /^[0-9a-f]{64}$/);
  assert.notEqual(newKey, goodKey);

  const rows = readLines(after.file).map((line) => JSON.parse(line));
  const reset = rows.find((row) => row.action === 'audit-key-reset');
  assert.ok(reset, '缺少 audit-key-reset 记录');
  assert.equal(reset.result, 'warn');
  assert.equal(reset.prev, rows[0].sig, 'key-reset 记录应接在旧链尾之后');

  // 旧密钥签名无法用新密钥验证：verify 必须报错而不是崩溃
  const result = audit.verify();
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt.reason, 'sig-mismatch');
  assert.equal(result.brokenAt.line, 1);
});

test('log() 对坏入参不抛错，返回 ok:false', (t) => {
  setup(t);
  for (const bad of [null, undefined, '字符串', 42, [], { result: 'ok' }, { action: 'x', result: 'maybe' }]) {
    let result;
    assert.doesNotThrow(() => {
      result = audit.log(bad);
    }, `入参 ${JSON.stringify(bad)} 不应抛错`);
    assert.equal(result.ok, false);
    assert.match(result.error, /审计事件/);
  }
  // 坏入参不应写出任何审计行
  assert.equal(audit.query().length, 0);
});
