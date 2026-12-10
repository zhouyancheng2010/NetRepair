'use strict';

// 路径安全判定（CommonJS，纯函数为主，供 app/main.js 与单测共用）。
//
// 背景：删除类操作（移到回收站、恢复隔离文件）早期只用 `path.resolve()` 做字符串前缀比较，
// 可以被 `\\?\C:\Program Files\...`、`C:\PROGRA~1\...`、`\\server\share` 这类写法绕过。
// 这里统一先解前缀、再解真实路径（8.3 短名 / junction / 符号链接），最后按目录边界比较。

const fs = require('fs');
const path = require('path');

/** 去掉 Windows 扩展路径前缀（\\?\ 与 \\.\），并做 win32 归一化。 */
function normWinPath(value) {
  let s = value === null || value === undefined ? '' : String(value);
  s = s.replace(/^\\\\\?\\/, '').replace(/^\\\\\.\\/, '');
  if (s === '') return '';
  try {
    s = path.win32.normalize(s);
  } catch (e) {
    // 保持原样
  }
  return s;
}

/**
 * 解析成真实的绝对路径：能解开 8.3 短名、junction、符号链接。
 * 目标不存在时，逐级向上找到存在的祖先再拼回剩余段（否则 `C:\PROGRA~1\evil.dll` 这类写法会漏判）。
 */
function realWinPath(value) {
  const abs = path.resolve(normWinPath(value));
  try {
    return fs.realpathSync.native(abs);
  } catch (e) {
    // 继续向下走"最近存在的祖先"分支
  }
  const rest = [];
  let current = abs;
  for (let i = 0; i < 16; i += 1) {
    try {
      const real = fs.realpathSync.native(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (e) {
      const parent = path.dirname(current);
      if (parent === current) break;
      rest.push(path.basename(current));
      current = parent;
    }
  }
  return abs;
}

/** 把一组根目录归一化（去尾部分隔符、小写）。 */
function normalizeRoots(roots) {
  const list = Array.isArray(roots) ? roots : [];
  return list
    .map((root) => normWinPath(root).toLowerCase().replace(/\\+$/, ''))
    .filter((root) => root !== '');
}

/**
 * 判断 target 是否落在任一受保护根下（Windows / Program Files / ProgramData 等）。
 * @param {string} target 待判定路径
 * @param {string[]} [roots] 受保护根；缺省用当前机器的系统目录
 * @returns {boolean}
 */
function isProtectedPath(target, roots) {
  const lower = realWinPath(target).toLowerCase();
  if (!lower) return false;
  const list = normalizeRoots(roots || defaultProtectedRoots());
  return list.some((root) => lower === root || lower.startsWith(root + '\\'));
}

/** 当前机器的受保护根（Windows / Program Files / Program Files (x86) / ProgramData）。 */
function defaultProtectedRoots() {
  return [
    process.env.SystemRoot || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    process.env.ProgramData || 'C:\\ProgramData',
  ];
}

module.exports = {
  normWinPath,
  realWinPath,
  isProtectedPath,
  defaultProtectedRoots,
};
