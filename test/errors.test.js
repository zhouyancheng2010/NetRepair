'use strict';

// 错误码体系单元测试：node:test + node:assert/strict，全部在临时目录内构造数据。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CODES, LEVELS, codeOf, makeError, toUserMessage, classify } = require('../app/errors.js');

const REQUIRED_NAMES = [
  'PS_NO_RESULT',
  'PS_TIMEOUT',
  'BACKEND_FAILED',
  'BACKEND_TIMEOUT',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'INVALID_INPUT',
  'NETWORK_UNREACHABLE',
  'UPDATE_HASH_MISMATCH',
  'UNKNOWN',
];

const CODE_RE = /^E\d{4}$/;
const CJK_RE = /[\u4e00-\u9fa5]/;
const CODE_SUFFIX_RE = /（错误码 (E\d{4})）$/;

/** 创建一个纯临时目录，测试结束自动清理。 */
function makeTempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safecenter-errors-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** 去掉末尾的“（错误码 Exxxx）”，用于检查正文是否夹带英文/数字/堆栈。 */
function stripCode(message) {
  return message.replace(/（错误码 E\d{4}）$/, '');
}

test('CODES：覆盖全部必需错误码，code 唯一且格式为 E+四位数字', () => {
  for (const name of REQUIRED_NAMES) {
    assert.ok(Object.hasOwn(CODES, name), `CODES 缺少 ${name}`);
  }

  const seen = new Set();
  for (const [name, def] of Object.entries(CODES)) {
    assert.equal(typeof def, 'object', `${name} 的定义应为对象`);
    assert.equal(typeof def.code, 'string', `${name}.code 应为字符串`);
    assert.match(def.code, CODE_RE, `${name}.code 格式错误: ${def.code}`);
    assert.ok(!seen.has(def.code), `错误码重复: ${name} -> ${def.code}`);
    seen.add(def.code);

    assert.ok(LEVELS.includes(def.level), `${name}.level 非法: ${def.level}`);
    assert.equal(typeof def.message, 'string');
    assert.equal(typeof def.hint, 'string');
    assert.ok(def.message.length > 0, `${name}.message 不能为空`);
    assert.ok(def.hint.length > 0, `${name}.hint 不能为空`);
    assert.match(def.message, CJK_RE, `${name}.message 应为中文`);
    assert.match(def.hint, CJK_RE, `${name}.hint 应为中文`);
    // 用户可见文案不应夹带内部英文标识
    assert.doesNotMatch(def.message, /[A-Za-z]/, `${name}.message 不应含英文: ${def.message}`);
    assert.doesNotMatch(def.hint, /[A-Za-z]/, `${name}.hint 不应含英文: ${def.hint}`);
  }

  // 每个错误码不重复、且数量与定义一致
  assert.equal(seen.size, Object.keys(CODES).length);
});

test('CODES：总表与单条定义均为只读，防止运行期被篡改', () => {
  assert.equal(Object.isFrozen(CODES), true);
  for (const def of Object.values(CODES)) assert.equal(Object.isFrozen(def), true);
  assert.equal(Object.isFrozen(LEVELS), true);
});

test('codeOf：已知名称/错误码返回对应 code，未知输入回退 UNKNOWN', () => {
  assert.equal(codeOf('PS_NO_RESULT'), 'E1001');
  assert.equal(codeOf('NOT_FOUND'), CODES.NOT_FOUND.code);
  assert.equal(codeOf('  UNKNOWN  '), CODES.UNKNOWN.code);
  // 兼容直接传错误码
  assert.equal(codeOf('E5001'), CODES.UPDATE_HASH_MISMATCH.code);
  // 未知 / 非字符串 / 空串一律回退
  assert.equal(codeOf('NOT_A_REAL_CODE'), CODES.UNKNOWN.code);
  assert.equal(codeOf(), CODES.UNKNOWN.code);
  assert.equal(codeOf(null), CODES.UNKNOWN.code);
  assert.equal(codeOf(42), CODES.UNKNOWN.code);
  assert.match(codeOf('whatever'), CODE_RE);
});

test('makeError：结构完整、字段取自 CODES、detail 原样保留', () => {
  const err = makeError('PERMISSION_DENIED', 'spawn EPERM');
  assert.deepEqual(Object.keys(err), ['code', 'level', 'message', 'hint', 'detail']);
  assert.equal(err.code, CODES.PERMISSION_DENIED.code);
  assert.equal(err.level, CODES.PERMISSION_DENIED.level);
  assert.equal(err.message, CODES.PERMISSION_DENIED.message);
  assert.equal(err.hint, CODES.PERMISSION_DENIED.hint);
  assert.equal(err.detail, 'spawn EPERM');

  // 未传 detail 时为空串，而不是 undefined
  const empty = makeError('PS_TIMEOUT');
  assert.equal(empty.detail, '');
  assert.equal(empty.code, 'E1002');

  // 未知名称回退 UNKNOWN，不抛异常
  const unknown = makeError('SOMETHING_ELSE', 'raw');
  assert.equal(unknown.code, CODES.UNKNOWN.code);
  assert.equal(unknown.level, CODES.UNKNOWN.level);
  assert.equal(unknown.detail, 'raw');

  const undefinedName = makeError(undefined, 'x');
  assert.equal(undefinedName.code, CODES.UNKNOWN.code);
});

test('toUserMessage：Error / 字符串 / 对象三种输入均含中文与错误码', () => {
  const fromError = toUserMessage(new Error('spawn EPERM'));
  assert.match(fromError, CJK_RE);
  assert.match(fromError, CODE_SUFFIX_RE);
  assert.equal(fromError.match(CODE_SUFFIX_RE)[1], CODES.PERMISSION_DENIED.code);

  const fromString = toUserMessage('操作超时，请稍后再试');
  assert.match(fromString, CJK_RE);
  assert.equal(fromString.match(CODE_SUFFIX_RE)[1], CODES.PS_TIMEOUT.code);

  const fromObject = toUserMessage({ error: 'BACKEND_FAILED', detail: 'child exited with 3' });
  assert.match(fromObject, CJK_RE);
  assert.equal(fromObject.match(CODE_SUFFIX_RE)[1], CODES.BACKEND_FAILED.code);

  const fromCodeOnly = toUserMessage({ code: 'E5001' });
  assert.equal(fromCodeOnly.match(CODE_SUFFIX_RE)[1], CODES.UPDATE_HASH_MISMATCH.code);

  // 未知输入也必须是完整的中文提示 + 错误码
  for (const unknown of [null, undefined, {}, 12345, '完全不相关的一句话']) {
    const message = toUserMessage(unknown);
    assert.match(message, CJK_RE);
    assert.equal(message.match(CODE_SUFFIX_RE)[1], CODES.UNKNOWN.code);
  }
});

test('classify：六类典型文本按规则归类', () => {
  const cases = [
    // 超时 -> PS_TIMEOUT
    ['执行超时：等待 30000ms 无响应', 'PS_TIMEOUT'],
    ['operation timeout after 30s', 'PS_TIMEOUT'],
    // 权限 -> PERMISSION_DENIED
    ['拒绝访问。', 'PERMISSION_DENIED'],
    ['spawn EPERM', 'PERMISSION_DENIED'],
    ['write EACCES: permission denied', 'PERMISSION_DENIED'],
    ['错误 win32:5', 'PERMISSION_DENIED'],
    ['退出码 5', 'PERMISSION_DENIED'],
    // 无结果 -> PS_NO_RESULT
    ['PS_NO_RESULT', 'PS_NO_RESULT'],
    ['命令执行后未返回结果', 'PS_NO_RESULT'],
    // 校验 -> UPDATE_HASH_MISMATCH
    ['SHA256 校验失败', 'UPDATE_HASH_MISMATCH'],
    ['哈希不一致', 'UPDATE_HASH_MISMATCH'],
    // 不存在 -> NOT_FOUND
    ['目标文件不存在', 'NOT_FOUND'],
    ['Error: not found', 'NOT_FOUND'],
    ['ENOENT: no such file or directory', 'NOT_FOUND'],
    // 已存在 -> ALREADY_EXISTS
    ['文件已存在', 'ALREADY_EXISTS'],
    ['EEXIST: already exists', 'ALREADY_EXISTS'],
    // 参数 -> INVALID_INPUT
    ['win32:87 INVALID_PARAMETER', 'INVALID_INPUT'],
    ['INVALID_ARGUMENT：参数无效', 'INVALID_INPUT'],
  ];

  for (const [text, expected] of cases) {
    assert.equal(classify(text), expected, `文本「${text}」应归类为 ${expected}`);
  }
});

test('classify：网络类文本单独归类，且不被 NOT_FOUND 抢占', () => {
  assert.equal(classify('spawn ENOTFOUND example.com'), 'NETWORK_UNREACHABLE');
  assert.equal(classify('net::ERR_CONNECTION_REFUSED'), 'NETWORK_UNREACHABLE');
  assert.equal(classify('网络连接不可用'), 'NETWORK_UNREACHABLE');
  assert.equal(classify('无法连接服务器'), 'NETWORK_UNREACHABLE');
  assert.equal(classify('ECONNREFUSED 127.0.0.1:8080'), 'NETWORK_UNREACHABLE');
});

test('classify：对象优先采信已带错误码名称/错误码，不被 detail 带偏', () => {
  assert.equal(classify({ error: 'ALREADY_EXISTS', detail: '文件不存在' }), 'ALREADY_EXISTS');
  assert.equal(classify({ code: 'E2002' }), 'BACKEND_TIMEOUT');
  assert.equal(classify({ error: 'PS_NO_RESULT' }), 'PS_NO_RESULT');
  assert.equal(classify(new Error('SHA256 校验失败')), 'UPDATE_HASH_MISMATCH');

  // 对象内部文本也能分类
  assert.equal(classify({ error: '', detail: 'win32:87' }), 'INVALID_INPUT');
});

test('classify：未知输入兜底 UNKNOWN', () => {
  for (const value of [undefined, null, '', '   ', '小猫打翻了水杯', 42, true, {}, [], () => {}]) {
    assert.equal(classify(value), 'UNKNOWN', `输入 ${String(value)} 应回退 UNKNOWN`);
  }
  assert.equal(classify('BACKEND_FAILED'), 'BACKEND_FAILED');
  assert.equal(classify('后台服务异常'), 'BACKEND_FAILED');
});

test('toUserMessage：不泄露英文堆栈、内部错误标识与原始路径', (t) => {
  const root = makeTempDir(t);
  const fakePath = path.join(root, 'not-exists.log');

  const stackError = new Error(
    `Error: spawn EPERM at Object.<anonymous> (${fakePath}:212:17)\n` +
      '    at Module._compile (node:internal/modules/cjs/loader:1234:14)',
  );
  stackError.code = 'EPERM';

  const messages = [
    toUserMessage(stackError),
    toUserMessage('win32:87 INVALID_PARAMETER at C:\\app\\main.js:212:17'),
    toUserMessage({ error: 'PS_NO_RESULT', detail: 'win32:87 INVALID_PARAMETER' }),
    toUserMessage({ code: 'E3001', detail: fakePath }),
  ];

  for (const message of messages) {
    assert.match(message, CJK_RE);
    assert.match(message, CODE_SUFFIX_RE);
    assert.ok(!message.includes('\n'), `不应包含换行: ${JSON.stringify(message)}`);
    // 去掉末尾错误码后，正文必须只剩中文标点/汉字（无英文、数字、路径）
    const body = stripCode(message);
    assert.doesNotMatch(body, /[A-Za-z0-9]/, `正文泄露内部信息: ${message}`);
    assert.ok(!body.includes('at '), `正文泄露堆栈: ${message}`);
    assert.ok(!body.includes(root), `正文泄露原始路径: ${message}`);
    assert.ok(!message.includes('EPERM'));
    assert.ok(!message.includes('PS_NO_RESULT'));
    assert.ok(!message.includes('win32:87'));
    assert.ok(!message.includes('BACKEND_FAILED'));
  }
});

test('toUserMessage：同一错误码的提示稳定，且与 CODES 文案一致', () => {
  const first = toUserMessage({ error: 'NETWORK_UNREACHABLE', detail: 'x' });
  const second = toUserMessage('网络连接不可用');
  assert.equal(first, second);
  assert.equal(first, `${CODES.NETWORK_UNREACHABLE.message}（错误码 E4001）`);
});
