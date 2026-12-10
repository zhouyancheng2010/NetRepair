'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const guard = require('../app/path-guard.js');

const ROOTS = ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData'];

test('normWinPath：去掉 \\\\?\\ 与 \\\\.\\ 前缀并归一化分隔符', () => {
  assert.equal(guard.normWinPath('\\\\?\\C:\\Windows\\System32\\a.dll'), 'C:\\Windows\\System32\\a.dll');
  assert.equal(guard.normWinPath('\\\\.\\C:\\Windows\\a'), 'C:\\Windows\\a');
  assert.equal(guard.normWinPath('C:/Windows/a'), 'C:\\Windows\\a');
  assert.equal(guard.normWinPath(null), '');
});

test('isProtectedPath：系统目录一律命中（含大小写、尾部分隔符、根自身）', () => {
  for (const p of [
    'C:\\Windows',
    'C:\\Windows\\',
    'c:\\windows\\System32\\drivers\\etc\\hosts',
    'C:\\Program Files\\App\\x.exe',
    'C:\\Program Files (x86)\\App\\x.exe',
    'C:\\ProgramData\\x',
  ]) {
    assert.equal(guard.isProtectedPath(p, ROOTS), true, `${p} 应判定为受保护`);
  }
});

test('isProtectedPath：扩展路径前缀与 8.3 写法绕不过去（旧实现可绕过）', () => {
  assert.equal(guard.isProtectedPath('\\\\?\\C:\\Program Files\\evil.dll', ROOTS), true);
  assert.equal(guard.isProtectedPath('\\\\.\\C:\\Windows\\x', ROOTS), true);
  assert.equal(guard.isProtectedPath('C:\\PROGRA~1\\evil.dll', ROOTS), true, '8.3 短名应被 realpath 解开');
});

test('isProtectedPath：用户目录与相对路径不命中', () => {
  for (const p of [
    'C:\\Users\\Administrator\\Downloads\\a.bin',
    os.tmpdir() + '\\a.bin',
    'D:\\Backup\\x.bin',
  ]) {
    assert.equal(guard.isProtectedPath(p, ROOTS), false, `${p} 不应判定为受保护`);
  }
});

test('isProtectedPath：目录边界正确（C:\\WindowsOld 不算 C:\\Windows 的子目录）', () => {
  assert.equal(guard.isProtectedPath('C:\\WindowsOld\\a.dll', ROOTS), false);
  assert.equal(guard.isProtectedPath('C:\\Program Files (x86)\\a.exe', ROOTS), true);
});

test('realWinPath：不存在的路径返回绝对路径（会解开祖先的 8.3 短名）而不是抛错', () => {
  const ghost = path.join(os.tmpdir(), 'nr-not-exist-' + Date.now(), 'x.bin');
  const out = guard.realWinPath(ghost);
  assert.equal(path.isAbsolute(out), true);
  assert.ok(out.toLowerCase().endsWith('\\x.bin'), out);
});

test('realWinPath：存在的临时文件能解析成真实路径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-guard-'));
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');
  try {
    const out = guard.realWinPath(file);
    assert.equal(path.isAbsolute(out), true);
    assert.ok(fs.existsSync(out));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('defaultProtectedRoots：覆盖 SystemRoot / ProgramFiles / ProgramData', () => {
  const roots = guard.defaultProtectedRoots().map((r) => String(r).toLowerCase());
  assert.ok(roots.some((r) => r.includes('windows')));
  assert.ok(roots.some((r) => r.includes('program files')));
  assert.ok(roots.some((r) => r.includes('programdata')));
});
