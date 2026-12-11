'use strict';

// 升级包的 Authenticode 签名校验（CommonJS，可单测）。
//
// 为什么单独成模块：main.js 里拼 PowerShell 命令容易出引号事故，
// 这里集中处理"路径转义 + 超时 + 输出解析"，并且方便单测。
//
// 返回 { status, thumbprint }：
//   status 是 PowerShell Get-AuthenticodeSignature 的 Status（Valid / UnknownError / NotSigned …）
//   自签名证书在未导入信任的机器上会是 UnknownError，但 SignerCertificate 仍然存在，
//   所以策略层要同时看 status 与 thumbprint，不能只看 status。

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

/** PowerShell 单引号字符串转义（' 翻倍）。 */
function psSingleQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

/** 拼一条读取签名状态的 PowerShell 命令。 */
function buildCommand(file) {
  // 输出固定为 "<Status>|<Thumbprint>"，没有签名时是 "NOSIG|"
  return [
    '$ErrorActionPreference = "Stop";',
    '$s = Get-AuthenticodeSignature -LiteralPath ' + psSingleQuote(file) + ';',
    'if ($s -and $s.SignerCertificate) { $s.Status.ToString() + "|" + $s.SignerCertificate.Thumbprint } else { "NOSIG|" }',
  ].join(' ');
}

/**
 * 读取文件的 Authenticode 签名。
 * @param {string} file 目标文件
 * @param {number} [timeoutMs] 超时（默认 15s）
 * @returns {Promise<{status:string, thumbprint:string}>}
 */
function verifyAuthenticode(file, options) {
  const opts = (typeof options === 'number') ? { timeoutMs: options } : (options || {});
  const spawnImpl = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const limit = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15000;
  return new Promise((resolve, reject) => {
    if (typeof file !== 'string' || !file.trim()) return reject(new Error('缺少待校验文件'));
    let child;
    try {
      child = spawnImpl('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildCommand(file),
      ], { windowsHide: true });
    } catch (e) {
      return reject(e);
    }
    let out = '';
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) { /* 忽略 */ }
      finish(reject, new Error('签名校验超时'));
    }, limit);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('close', () => {
      clearTimeout(timer);
      const text = out.trim();
      const idx = text.indexOf('|');
      if (idx < 0) return finish(resolve, { status: 'UNKNOWN', thumbprint: '' });
      finish(resolve, { status: text.slice(0, idx).trim() || 'UNKNOWN', thumbprint: text.slice(idx + 1).trim() });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      finish(reject, e);
    });
  });
}

/** 默认策略：指纹来自本项目的自签名证书；require=false 时校验失败只告警不拦截。 */
const DEFAULT_POLICY = Object.freeze({
  thumbprint: '068EBEAC616A305CB38214EE9EFB540190BA1D4B',
  require: false,
});

/**
 * 读取 `signing.json`（与 main.js 同目录）。缺失或损坏时返回默认策略。
 * @param {string} dir 应用目录
 * @returns {{thumbprint:string, require:boolean}}
 */
function loadPolicy(dir) {
  const policy = { thumbprint: DEFAULT_POLICY.thumbprint, require: DEFAULT_POLICY.require };
  try {
    const raw = fs.readFileSync(path.join(dir || __dirname, 'signing.json'), 'utf8');
    const cfg = JSON.parse(raw);
    if (cfg && typeof cfg.thumbprint === 'string' && cfg.thumbprint.trim()) policy.thumbprint = cfg.thumbprint.trim();
    if (cfg && typeof cfg.require === 'boolean') policy.require = cfg.require;
  } catch (e) {
    // 没有配置就用默认值
  }
  return policy;
}

/**
 * 判定签名是否可信。
 * @param {{status:string, thumbprint:string}} sig
 * @param {{thumbprint:string}} policy
 * @returns {boolean}
 */
function signatureTrusted(sig, policy) {
  if (!sig || !sig.thumbprint) return false;
  const pinned = policy && policy.thumbprint ? String(policy.thumbprint).toUpperCase() : '';
  if (pinned && String(sig.thumbprint).toUpperCase() !== pinned) return false;
  return String(sig.status) === 'Valid';
}

module.exports = { verifyAuthenticode, loadPolicy, signatureTrusted, psSingleQuote, DEFAULT_POLICY };
