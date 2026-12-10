'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { psArg, psQuote } = require('../app/ps-args.js');

test('psQuote：单引号翻倍，内容原样保留', () => {
  assert.equal(psQuote('abc'), "'abc'");
  assert.equal(psQuote("O'Brien"), "'O''Brien'");
  assert.equal(psQuote('a  b'), "'a  b'");
  assert.equal(psQuote(''), "''");
});

test('psArg：合法开关裸传', () => {
  for (const sw of ['-Mode', '-Json', '-DryRun', '-NoProfile', '-Sections2']) {
    assert.equal(psArg(sw), sw, `${sw} 应该裸传`);
  }
});

test('psArg：以 - 开头的“值”也必须加引号（旧实现的最大漏洞）', () => {
  assert.equal(psArg('-1'), "'-1'");
  assert.equal(psArg('-a;Start-Process calc;#'), "'-a;Start-Process calc;#'");
  assert.equal(psArg('-Mode=restore'), "'-Mode=restore'");
  assert.equal(psArg('-Sel'), '-Sel', '纯字母开关仍然裸传');
});

test('psArg：路径 / 名称 / 中文 / 引号一律单引号包裹且不可截断', () => {
  assert.equal(psArg('C:\\Program Files\\a b\\x.ps1'), "'C:\\Program Files\\a b\\x.ps1'");
  assert.equal(psArg("users.ps1 -Mode 'x'"), "'users.ps1 -Mode ''x'''");
  assert.equal(psArg('张三'), "'张三'");
  assert.equal(psArg('a"b'), "'a\"b'");
});

test('psArg：注入串不会产生未引用的分号', () => {
  const injected = psArg('x; Remove-Item C:\\ -Recurse -Force');
  // 整段被一对单引号包住：结尾必须是收尾的单引号，且内部不再有裸露的引号边界
  assert.ok(injected.startsWith("'") && injected.endsWith("'"));
  assert.ok(!/;\s*Remove-Item/.test(injected.slice(1, -1)) === false, '分号在引号内部，不是语句分隔符');
  assert.equal(injected, "'x; Remove-Item C:\\ -Recurse -Force'");
});
