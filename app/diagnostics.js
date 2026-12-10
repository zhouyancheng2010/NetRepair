'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const audit = require('./audit.js');

const DEFAULT_SETTINGS = {
  autoScan: true,
  showAdvanced: true,
  confirmClean: false,
  closeToTray: true,
  windowBounds: null,
};
const PS_TIMEOUT_MS = 5000;
let psVersionPromise = null;

// 审计目录：默认 %APPDATA%\safe-center\audit，测试可用环境变量覆盖
function auditDir() {
  const override = process.env.SAFECENTER_AUDIT_DIR;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'safe-center', 'audit');
}

// 与 Electron userData 同级：%APPDATA%\safe-center
function baseDir() {
  return path.dirname(auditDir());
}

function settingsFile() {
  return path.join(baseDir(), 'settings.json');
}

function logsDir() {
  return path.join(baseDir(), 'logs');
}

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

function readAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return pkg && pkg.version ? String(pkg.version) : '未知';
  } catch (e) {
    return '未知';
  }
}

function readSettings() {
  const settings = Object.assign({}, DEFAULT_SETTINGS);
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      Object.assign(settings, parsed);
    }
  } catch (e) {
    // 设置缺失或损坏时使用默认值
  }
  return settings;
}

function getDiskFreeGB() {
  const roots = [];
  try {
    roots.push(path.parse(__dirname).root);
  } catch (e) {
    // 忽略
  }
  try {
    const cwdRoot = path.parse(process.cwd()).root;
    if (!roots.includes(cwdRoot)) roots.push(cwdRoot);
  } catch (e) {
    // 忽略
  }
  for (const root of roots) {
    try {
      const stat = fs.statfsSync(root || path.sep);
      const bytes = Number(stat.bavail) * Number(stat.bsize);
      if (Number.isFinite(bytes) && bytes >= 0) {
        return Math.round((bytes / 1024 ** 3) * 10) / 10;
      }
    } catch (e) {
      // 尝试下一个根目录
    }
  }
  return 0;
}

function runPowerShell(command) {
  return new Promise((resolve) => {
    const args = ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'];
    try {
      execFile(command, args, { windowsHide: true, timeout: PS_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (err, stdout) => {
        if (err) return resolve('');
        const line = String(stdout || '')
          .split(/\r?\n/)
          .map((item) => item.trim())
          .find((item) => /^\d+(?:\.\d+)+$/.test(item));
        resolve(line || '');
      });
    } catch (e) {
      resolve('');
    }
  });
}

function readPsVersionFromRegistry(major) {
  return new Promise((resolve) => {
    const key = `HKLM\\SOFTWARE\\Microsoft\\PowerShell\\${major}\\PowerShellEngine`;
    try {
      execFile('reg.exe', ['query', key, '/v', 'PowerShellVersion'], {
        windowsHide: true,
        timeout: 2000,
        maxBuffer: 64 * 1024,
      }, (err, stdout) => {
        if (err) return resolve('');
        const match = /PowerShellVersion\s+REG_SZ\s+(\d+(?:\.\d+)+)/i.exec(String(stdout || ''));
        resolve(match ? match[1] : '');
      });
    } catch (e) {
      resolve('');
    }
  });
}

async function getPsVersion() {
  if (!psVersionPromise) psVersionPromise = detectPsVersion();
  return psVersionPromise;
}

async function detectPsVersion() {
  // Windows PowerShell 版本可从注册表快速读取，避免启动 PowerShell 的秒级开销
  if (process.platform === 'win32') {
    const version = await readPsVersionFromRegistry('3') || await readPsVersionFromRegistry('1');
    if (version) return version;
  }
  const candidates = process.platform === 'win32'
    ? ['powershell.exe', 'pwsh.exe']
    : ['pwsh', 'powershell'];
  for (const command of candidates) {
    const version = await runPowerShell(command);
    if (version) return version;
  }
  return '未知';
}

function countAudit() {
  try {
    return audit.query({ limit: Number.MAX_SAFE_INTEGER }).length;
  } catch (e) {
    return 0;
  }
}

/**
 * 列出日志目录中的普通文件，按修改时间倒序。
 * @returns {Array<{name: string, size: number, mtime: string}>}
 */
function listLogFiles(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return [];
  const target = path.resolve(dir.trim());
  let names;
  try {
    names = fs.readdirSync(target);
  } catch (e) {
    return [];
  }
  const files = [];
  for (const name of names) {
    try {
      const stat = fs.statSync(path.join(target, name));
      if (!stat.isFile()) continue;
      files.push({ name, size: stat.size, mtime: stat.mtime.toISOString() });
    } catch (e) {
      // 忽略读取失败的条目
    }
  }
  return files.sort((a, b) => b.mtime.localeCompare(a.mtime) || a.name.localeCompare(b.name));
}

/**
 * 采集诊断信息，不依赖 electron。
 */
async function collectInfo() {
  const psVersion = await getPsVersion();
  const cpus = os.cpus();
  return {
    time: new Date().toISOString(),
    appVersion: readAppVersion(),
    os: {
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      hostname: os.hostname(),
      type: os.type(),
      version: typeof os.version === 'function' ? os.version() : '',
    },
    psVersion,
    cpus: Array.isArray(cpus) ? cpus.length : 0,
    memoryMB: Math.round(os.totalmem() / 1024 ** 2),
    diskFreeGB: getDiskFreeGB(),
    settings: readSettings(),
    auditCount: countAudit(),
    logs: listLogFiles(logsDir()),
  };
}

/**
 * 生成诊断快照 JSON 文件。
 * @returns {Promise<{ok: boolean, file: string, info: object|null, error?: string}>}
 */
async function writeSnapshot(outJsonFile) {
  let file = '';
  try {
    if (typeof outJsonFile !== 'string' || !outJsonFile.trim()) {
      throw new Error('快照输出路径不能为空');
    }
    file = path.resolve(outJsonFile.trim());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const info = await collectInfo();
    fs.writeFileSync(file, JSON.stringify(info, null, 2), 'utf8');
    return { ok: true, file, info };
  } catch (err) {
    return { ok: false, file, info: null, error: `写入诊断快照失败：${errorText(err)}` };
  }
}

module.exports = { collectInfo, listLogFiles, writeSnapshot };
