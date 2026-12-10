'use strict';

// PowerShell 参数拼装（CommonJS，纯函数，供 app/main.js 与单测共用）。
//
// 旧实现：只有匹配 /^-[A-Za-z]/ 的值才裸传，其余加引号 —— 值以 "-" 开头就会被当成开关，
// 里面带 ";" 就能截断整条 powershell 语句（如 `-ProcId "-a;Start-Process calc;#"`）。
// 现在：只有"纯开关形状"（-Mode / -Json / -DryRun，字母开头且只含字母数字与连字符）才裸传，
// 其余一律单引号包裹并把内部单引号翻倍，任何 ; ' 空格 引号都无法逃逸。

/** 纯开关形状：-Mode、-Json、-DryRun、-NoProfile2 …（不含 = : ; ' 空格 等） */
const PS_SWITCH_RE = /^-[A-Za-z][A-Za-z0-9-]{0,24}$/;

/** PowerShell 单引号字符串：内部 ' 翻倍。 */
function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

/**
 * 拼一个参数：白名单开关裸传，其余按单引号字符串处理。
 * @param {*} value 参数值
 * @returns {string} 可直接拼进命令行的片段
 */
function psArg(value) {
  const text = String(value);
  return PS_SWITCH_RE.test(text) ? text : psQuote(text);
}

module.exports = { PS_SWITCH_RE, psQuote, psArg };
