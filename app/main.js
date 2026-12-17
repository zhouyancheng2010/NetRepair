const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, screen, dialog, Notification, clipboard, webContents } = require('electron');
const path = require('path');
const fs = require('fs');
const __T0 = Date.now();
function markStartup(tag) {
  try {
    // 用 app.getPath('userData')：正常是 %APPDATA%\safe-center，验收时可用 --user-data-dir 隔离
    let dir;
    try { dir = app.getPath('userData'); } catch (e) { dir = path.join(process.env.APPDATA || '', 'safe-center'); }
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'startup.log'), String(Date.now() - __T0) + '\t' + tag + '\n', 'utf8');
  } catch (e) {}
}
const { execFile } = require('child_process');
const os = require('os');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const errorsMod = require('./errors');
const audit = require('./audit');

/* ---------------- 安全基座（必须最先安装） ----------------
 * 1) IPC 统一包装放在文件顶部：所有 handler 都获得 userMessage 兜底与审计，
 *    不再依赖"某行之后注册"（旧实现有 62 个通道漏审）。
 * 2) PS 参数一律加引号，只有严格白名单形状的开关才裸传（旧实现值以 - 开头即免引号 → 可注入）。
 * 3) 路径判定先解 \\?\ / 8.3 / junction，再比系统目录前缀。
 */
const AUDITED_CHANNELS = new Set([
  'clean', 'fix', 'fixAll', 'scan', 'svcCtl', 'procKill', 'harden', 'bsodFix', 'ldCtl',
  'printerAction', 'snapshotImport', 'restartExplorer', 'powerApply', 'ctxBatch',
  'usersAction', 'usersImport', 'usersImportCsv', 'credAction', 'credImport', 'smbAction', 'smbImport',
  'startupAction', 'qaRestore', 'qaImportRestore', 'qaAutoTask', 'updateInstall', 'cryptRun',
]);

function currentUser() {
  try { return String(process.env.USERNAME || os.userInfo().username || ''); } catch (e) { return ''; }
}

/** 审计目标：去掉口令/密钥类字段，避免把明文写进审计日志。 */
function auditTarget(channel, req) {
  if (channel === 'cryptRun') return '[redacted]';
  try {
    const o = req && typeof req === 'object' ? Object.assign({}, req) : {};
    ['password', 'passphrase', 'pass', 'secret', 'key', 'privateKey', 'token', 'credential'].forEach((k) => {
      if (o[k] !== undefined) o[k] = '***';
    });
    return String(JSON.stringify(o)).slice(0, 200);
  } catch (e) { return ''; }
}

const __origIpcHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, fn) => __origIpcHandle(channel, async (event, req) => {
  const res = await fn(event, req);
  if (res && typeof res === 'object' && res.ok === false && !res.userMessage) {
    try { res.userMessage = errorsMod.toUserMessage(res.error || res.detail || '操作失败'); } catch (e) {}
  }
  if (AUDITED_CHANNELS.has(channel)) {
    try {
      audit.log({
        action: channel,
        target: auditTarget(channel, req),
        result: (res && res.ok === false) ? 'fail' : 'ok',
        detail: (res && res.error) || '',
        user: currentUser(),
      });
    } catch (e) {}
  }
  return res;
});

/** 只允许 --Xxx / -Xxx 这种"纯开关"裸传，其余一律单引号包裹（' 翻倍）。实现见 app/ps-args.js。 */
const psArgs = require('./ps-args');
const psQuote = psArgs.psQuote;
const psArg = psArgs.psArg;

// 路径安全判定放在独立模块里，便于单测（见 test/path-guard.test.js）
const pathGuard = require('./path-guard');
const normWinPath = pathGuard.normWinPath;
const realWinPath = pathGuard.realWinPath;
const isProtectedPath = pathGuard.isProtectedPath;

/**
 * 仅管理员可写的临时脚本目录（替代 %TEMP%，堵掉"先写脚本、再 UAC 执行"的 TOCTOU）。
 * 权限：SYSTEM 与 Administrators 完全控制，其余无访问。
 *
 * 注意：icacls 在本机要 2 秒以上，绝不能每次 runPS 都跑（旧实现会让每个 PS 调用多等 2s，
 * 启动时的 netguard 两个调用直接把主线程堵住）。这里只做一次，且用异步 + 缓存 Promise。
 */
let scriptDirReady = null;
function ensureScriptDir() {
  if (scriptDirReady) return scriptDirReady;
  const dir = path.join(process.env.ProgramData || 'C:\\ProgramData', 'safe-center', 'run');
  scriptDirReady = new Promise((resolve) => {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { logLine('WARN', 'mkdir run dir: ' + e.message); }
    let child;
    try {
      child = spawn('icacls', [dir, '/inheritance:r', '/grant:r',
        '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { windowsHide: true });
    } catch (e) {
      logLine('WARN', 'icacls run dir: ' + e.message);
      return resolve(dir);
    }
    const done = () => resolve(dir);
    child.on('close', done);
    child.on('error', done);
    setTimeout(() => { try { child.kill(); } catch (e) {} resolve(dir); }, 8000);
  });
  return scriptDirReady;
}

const EXE_NAME = 'NetRepair.exe';

function resolveExe() {
  // 开发布局：<root>/app/main.js + <root>/core/NetRepair.exe
  const devPath = path.join(__dirname, '..', 'core', EXE_NAME);
  if (fs.existsSync(devPath)) return devPath;
  // 打包后：resources/core/NetRepair.exe
  const packedPath = path.join(process.resourcesPath, 'core', EXE_NAME);
  if (fs.existsSync(packedPath)) return packedPath;
  return devPath;
}

const EXE = resolveExe();

/* ---------------- 运行日志 ---------------- */
function logDir() {
  return path.join(app.getPath('userData'), 'logs');
}

function logLine(level, msg) {
  try {
    const dir = logDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'app.log');
    try {
      if (fs.statSync(file).size > 1024 * 1024) {
        fs.renameSync(file, path.join(dir, 'app.old.log'));
      }
    } catch (e) {}
    fs.appendFileSync(file, `[${new Date().toISOString()}] [${level}] ${msg}\r\n`, 'utf8');
  } catch (e) {}
}

function auditClean(ids, result) {
  try {
    const dir = logDir();
    fs.mkdirSync(dir, { recursive: true });
    let detail = '';
    if (result && result.actions) {
      detail = result.actions.map(a => `${a.name}(${a.bytes}B)`).join(', ');
    }
    const line = `[${new Date().toISOString()}] 清理 ${Array.isArray(ids) ? ids.join(',') : ids}`
      + ` 文件释放 ${(result && result.freedBytes) || 0} 字节`
      + ` | C盘可用变化 ${(result && result.diskFreedBytes) || 0} 字节`
      + ` | ${detail}\r\n`;
    fs.appendFileSync(path.join(dir, 'clean-audit.log'), line, 'utf8');
  } catch (e) {}
}

process.on('uncaughtException', (err) => {
  logLine('FATAL', `${err && err.message}\n${err && err.stack}`);
});
process.on('unhandledRejection', (err) => {
  logLine('ERROR', `unhandledRejection: ${err}`);
});

function parseViewArg(argv) {
  const hit = (argv || []).find(a => typeof a == 'string' && a.indexOf('--view=') === 0);
  return hit ? hit.slice(7) : '';
}

let win = null;
let tray = null;
let isQuitting = false;
let trayTipShown = false;

function createWindow(viewOverride) {
  // 恢复上次尺寸，但必须夹在当前屏幕可用区域内（换显示器/分辨率变化后不至于超屏）
  const area = screen.getPrimaryDisplay().workArea;
  const cfg = readSettings();
  const saved = cfg.windowBounds || {};
  const maxW = Math.max(900, area.width - 40);
  const maxH = Math.max(680, area.height - 40);
  // 版本变化时忽略旧尺寸，避免旧 windowBounds 把新默认尺寸盖掉
  const sameVersion = cfg.uiVersion === app.getVersion();
  const savedW = sameVersion && Number.isInteger(saved.width) ? saved.width : 0;
  const savedH = sameVersion && Number.isInteger(saved.height) ? saved.height : 0;
  const width = Math.min(savedW >= 1050 ? savedW : 1120, maxW);
  const height = Math.min(savedH >= 730 ? savedH : 780, maxH);

  let x = Number.isInteger(saved.x) ? saved.x : Math.round(area.x + (area.width - width) / 2);
  let y = Number.isInteger(saved.y) ? saved.y : Math.round(area.y + (area.height - height) / 2);
  // 位置也要夹住，避免窗口跑到屏幕外
  x = Math.min(Math.max(x, area.x), area.x + area.width - width);
  y = Math.min(Math.max(y, area.y), area.y + area.height - height);

  win = new BrowserWindow({
    width,
    height,
    x,
    y,
    minWidth: 1040,
    minHeight: 690,
    backgroundColor: '#f7fafd',
    title: '安全卫士',
    icon: path.join(__dirname, 'icon.ico'),
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#f7fafd',
      symbolColor: '#4a5a6e',
      height: 38
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  // 开机自启时静默启动（--hidden），不弹窗
  const startHidden = process.argv.includes('--hidden');
  // 导航守卫：主窗口只允许停留在本地 index.html。
  // 少了这一层，任何能把页面导航走的注入（例如局域网设备名 innerHTML）都会让 preload 重新执行并交出全部 IPC。
  const APP_URL = new URL('file:///' + path.join(__dirname, 'renderer', 'index.html').replace(/\\/g, '/')).href;
  win.webContents.on('will-navigate', (e, url) => {
    if (String(url).split('#')[0] !== APP_URL.split('#')[0]) {
      logLine('WARN', 'blocked will-navigate: ' + String(url).slice(0, 200));
      e.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    logLine('WARN', 'blocked window.open: ' + String(url).slice(0, 200));
    return { action: 'deny' };
  });
  win.webContents.on('will-attach-webview', (e) => {
    logLine('WARN', 'blocked will-attach-webview');
    e.preventDefault();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), {
    hash: viewOverride || parseViewArg(process.argv) || process.env.NETREPAIR_VIEW || ''
  });
  // 先显示窗口框架（背景色），内容随后绘制：用户感知启动 ≈ window-created
  if (!startHidden) {
    try { win.show(); markStartup('window-shown'); } catch (e) {}
  }
  win.once('ready-to-show', () => {
    markStartup('ready-to-show');
    try { if (!startHidden && !win.isVisible()) win.show(); markStartup('first-paint-shown'); } catch (e) {}
    try {
    const b = win.getBounds();
    writeSettings({ uiVersion: app.getVersion(), windowBounds: { x: b.x, y: b.y, width: b.width, height: b.height } });
  } catch (e) {}
  if (!startHidden) win.show();
  });

  let saveTimer = null;
  const persistBounds = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { if (win && !win.isDestroyed()) writeSettings({ windowBounds: win.getBounds() }); } catch (e) {}
    }, 500);
  };
  win.on('resize', persistBounds);
  win.on('move', persistBounds);

  // 关闭窗口 → 最小化到托盘，而不是退出
  win.on('close', (e) => {
    if (isQuitting) return;
    if (readSettings().closeToTray === false) {
      isQuitting = true;
      app.quit();
      return;
    }
    e.preventDefault();
    win.hide();
    if (tray && !trayTipShown) {
      trayTipShown = true;
      try {
        tray.displayBalloon({
          title: '安全卫士仍在运行',
          content: '已最小化到托盘，双击图标可重新打开；右键可选择退出。'
        });
      } catch (err) {}
    }
  });
}

function readJsonFile(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

// 非阻塞执行：等子进程结束再返回（替代 spawnSync，避免冻结主进程）
// taskId（可选）：登记到任务中心后，可被“取消”杀掉这个子进程
function runCapture(cmd, args, timeoutMs, taskId) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(cmd, args, { windowsHide: true }); }
    catch (e) { return resolve({ status: -1, stdout: '', stderr: e.message, timedOut: false }); }
    if (taskId) taskAttach(taskId, () => { try { child.kill(); } catch (e) {} });
    let out = '', err = '', timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch (e) {}
    }, timeoutMs || 180000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ status: -1, stdout: out, stderr: err + e.message, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout: out, stderr: err, timedOut }); });
  });
}

// 直接调用（当前进程已有管理员权限时）
async function callDirect(args, taskId) {
  const out = path.join(os.tmpdir(), `netrepair-direct-${Date.now()}.json`);
  const r = await runCapture(EXE, [...args, '--out', out], 180000, taskId);
  const j = readJsonFile(out);
  try { fs.unlinkSync(out); } catch (e) {}
  if (j) return j;
  if (r.timedOut) return { error: 'BACKEND_TIMEOUT', detail: '后端执行超时' };
  return {
    error: 'BACKEND_FAILED',
    detail: (r.stderr || r.stdout || '').toString().slice(0, 500)
  };
}

/**
 * 直连式长任务（网络检测 / 修复）：登记任务中心，需要时自动提权。
 * 提权阶段无法再取消（UAC 拉起的子进程不在本进程树里），会把任务标记为不可取消。
 */
async function directWithTask(args, meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const taskId = taskStart(m);
  let res;
  try {
    res = await callDirect(args, taskId);
    if (m.allowElevated && res && (res.elevated === false || res.error === 'NEED_ADMIN')) {
      taskAttach(taskId, null);
      taskUpdate(taskId, { message: '需要管理员权限，等待 UAC 授权…' });
      res = await callElevated(args);
    }
  } catch (e) {
    if (taskId) taskSettle(taskId, { ok: false, error: e.message });
    throw e;
  }
  const aborted = taskAborted(taskId);
  if (taskId) {
    if (aborted) taskSettle(taskId, { ok: false });
    else if (res && res.error) taskSettle(taskId, { ok: false, error: res.detail || res.error });
    else taskSettle(taskId, { ok: true, result: taskSummaryOf(res) });
  }
  if (aborted) {
    return { error: 'TASK_CANCELLED', detail: '任务已取消', cancelled: true, userMessage: '任务已取消' };
  }
  return res;
}

// 流式调用：边扫描边回报进度（仅用于不需要提权的扫描）
// meta（可选）= { type, label, timeoutMs }：提供时同步登记到任务中心，并支持取消
//              meta.id 复用已建任务（调用方自己结算）；meta.settle === false 表示不由本函数结算
function callStreaming(args, onProgress, meta) {
  const reuseId = meta && typeof meta.id === 'string' && meta.id ? meta.id : null;
  const taskId = reuseId || (meta ? taskStart(meta) : null);
  const ownsTask = !!taskId && !reuseId && !(meta && meta.settle === false);
  const timeoutMs = meta && Number.isFinite(Number(meta.timeoutMs)) ? Number(meta.timeoutMs) : 180000;
  return new Promise((resolve) => {
    const out = path.join(os.tmpdir(), `netrepair-stream-${Date.now()}.json`);
    let child;
    let settled = false;
    let timer = null;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      const aborted = taskAborted(taskId);
      if (taskId && ownsTask) {
        if (aborted) taskSettle(taskId, { ok: false });
        else if (res && res.error) taskSettle(taskId, { ok: false, error: res.detail || res.error });
        else taskSettle(taskId, { ok: true, result: taskSummaryOf(res) });
      }
      if (aborted) {
        resolve({ error: 'TASK_CANCELLED', detail: '任务已取消', cancelled: true, userMessage: '任务已取消' });
      } else {
        resolve(res);
      }
    };

    try {
      child = spawn(EXE, [...args, '--progress', '--out', out], { windowsHide: true });
    } catch (e) {
      return finish({ error: 'BACKEND_FAILED', detail: e.message });
    }
    if (taskId) taskAttach(taskId, () => { try { child.kill(); } catch (e) {} });
    // 与 callDirect 一致：流式调用也必须有超时，避免后端卡住时任务无限“进行中”
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill(); } catch (e) {}
        finish({ error: 'BACKEND_TIMEOUT', detail: '后端执行超时' });
      }, timeoutMs);
    }

    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const m = /^PROGRESS\|(\d+)\|(\d+)\|(.*)$/.exec(line.trim());
        if (!m) continue;
        const p = { done: Number(m[1]), total: Number(m[2]), label: m[3] };
        taskProgress(taskId, p);
        if (onProgress) onProgress(p);
      }
    });
    child.on('error', (e) => finish({ error: 'BACKEND_FAILED', detail: e.message }));
    child.on('close', () => {
      const j = readJsonFile(out);
      try { fs.unlinkSync(out); } catch (e) {}
      finish(j || { error: 'SCAN_FAILED' });
    });
  });
}

// 通过 UAC 提权调用
async function callElevated(args) {
  const out = path.join(os.tmpdir(), `netrepair-elev-${Date.now()}.json`);
  const allArgs = [...args, '--out', out];
  // 每个参数用 PS 单引号串包起来（内部 ' 翻倍），避免参数里的引号/分号截断脚本
  const quoted = allArgs
    .map(a => psQuote('"' + String(a).replace(/"/g, '""') + '"'))
    .join(',');
  const ps = [
    `$ErrorActionPreference='Stop'`,
    `try {`,
    `  $p = Start-Process -FilePath ${psQuote(EXE)} -ArgumentList ${quoted} -Verb RunAs -PassThru -Wait -WindowStyle Hidden`,
    `  exit $p.ExitCode`,
    `} catch { exit 1223 }`
  ].join('; ');

  const r = await runCapture('powershell.exe', ['-NoProfile', '-Command', ps], 1800000);

  if (r.status === 1223) {
    return { error: 'UAC_CANCELLED' };
  }

  const j = readJsonFile(out);
  try { fs.unlinkSync(out); } catch (e) {}
  if (j) return j;
  return { error: 'ELEVATED_FAILED', detail: (r.stderr || '').toString().slice(0, 500) };
}

ipcMain.handle('scan', async () => {
  // 网络检测走 C++ 子进程，登记任务后可以被真正取消
  return directWithTask(['--scan'], { type: 'net-scan', label: '网络检测' });
});

/* ---------------- 经典右键菜单 ---------------- */
const CLASSIC_MENU_CLSID = 'HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}';

function isClassicMenu() {
  const r = spawnSync('reg', ['query', CLASSIC_MENU_CLSID + '\\InprocServer32'], { windowsHide: true, encoding: 'utf8' });
  return r.status === 0;
}

ipcMain.handle('getClassicMenu', async () => isClassicMenu());

ipcMain.handle('setClassicMenu', async (event, enable) => {
  const key = CLASSIC_MENU_CLSID + '\\InprocServer32';
  if (enable) {
    // 默认值必须是空字符串；reg.exe 传空参会在某些情况下挂起，改用 PowerShell
    const ps = "New-Item -Path '" + key + "' -Force | Out-Null; "
      + "Set-ItemProperty -Path '" + key + "' -Name '(default)' -Value ''";
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 15000 });
  } else {
    spawnSync('reg', ['delete', CLASSIC_MENU_CLSID, '/f'], { windowsHide: true });
  }
  logLine('INFO', 'classicMenu -> ' + !!enable);
  return isClassicMenu();
});

ipcMain.handle('restartExplorer', async () => {
  try {
    spawnSync('taskkill', ['/f', '/im', 'explorer.exe'], { windowsHide: true });
    const child = spawn('explorer.exe', [], { detached: true, stdio: 'ignore' });
    child.unref();
    logLine('INFO', 'explorer restarted');
    return true;
  } catch (e) {
    logLine('ERROR', 'restartExplorer: ' + e.message);
    return false;
  }
});

ipcMain.handle('portScan', async (event, opts) => {
  const target = String((opts && opts.target) || '').trim();
  if (!target) return { error: 'NO_TARGET' };
  const full = !!(opts && opts.full);
  return callStreaming(['--portscan', target, full ? 'full' : 'common'], (p) => {
    try { event.sender.send('scan-progress', p); } catch (e) {}
  }, { type: 'portscan', label: '端口扫描 ' + target });
});
ipcMain.handle('conns', async () => callDirect(['--conns']));

ipcMain.handle('bsodScan', async () => callDirect(['--bsodscan']));
ipcMain.handle('bsodFix', async (event, action) => {
  const act = String(action || '');
  const allowed = ['enable-dump','clear-dumps','quick','faststartup','sfc','chkdsk'];
  if (!allowed.includes(act)) return { ok: false, error: 'BAD_ACTION' };
  // sfc/chkdsk 可能跑几十分钟：登记到任务中心（提权阶段不可取消，但至少可见）
  const taskId = taskStart({ type: 'bsod', label: '蓝屏修复：' + act });
  if (taskId) taskUpdate(taskId, { message: '需要管理员权限，等待 UAC 授权…' });
  const res = await callElevated(['--bsodfix', act]);
  if (taskId) {
    if (res && res.error) taskSettle(taskId, { ok: false, error: res.detail || res.error });
    else taskSettle(taskId, { ok: true, result: taskSummaryOf(res) });
  }
  logLine('INFO', 'bsodfix ' + act + ' -> ' + JSON.stringify(res && res.ok));
  return res;
});

ipcMain.handle('ldStatus', async () => callDirect(['--ldstatus']));
ipcMain.handle('ldCtl', async (event, action) => {
  const act = String(action || 'status');
  if (act !== 'start' && act !== 'stop') return { ok: false, error: 'BAD_ACTION' };
  const res = await callElevated(['--ldctl', act]);
  logLine('INFO', 'ldctl ' + act + ' -> ' + JSON.stringify(res && res.ok));
  return res;
});

ipcMain.handle('netInfo', async () => callDirect(['--netinfo']));
ipcMain.handle('publicIp', async () => callDirect(['--publicip']));
/* ---------------- 开机自启（固定键名，跨版本自愈） ---------------- */
const AUTOSTART_RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTOSTART_NAME = '安全卫士';

function autostartValue() {
  const t = autostartTarget();
  if (t !== process.execPath) return '"' + t + '"';
  return '"' + process.execPath + '" --hidden';
}

function readAutostart() {
  const r = spawnSync('reg', ['query', AUTOSTART_RUN, '/v', AUTOSTART_NAME], { windowsHide: true, encoding: 'utf8' });
  return r.status === 0;
}

function writeAutostart(enable) {
  if (!app.isPackaged) return false;
  if (enable) {
    const r = spawnSync('reg', ['add', AUTOSTART_RUN, '/v', AUTOSTART_NAME, '/t', 'REG_SZ', '/d', autostartValue(), '/f'],
                        { windowsHide: true, encoding: 'utf8' });
    return r.status === 0;
  }
  const r = spawnSync('reg', ['delete', AUTOSTART_RUN, '/v', AUTOSTART_NAME, '/f'], { windowsHide: true, encoding: 'utf8' });
  return r.status === 0;
}

// 清掉历史遗留（旧版本目录已不存在的 electron.app.* 项）
function cleanStaleAutostart() {
  const r = spawnSync('reg', ['query', AUTOSTART_RUN], { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) return 0;
  let removed = 0;
  for (const line of String(r.stdout).split(/\r?\n/)) {
    const m = /^\s{2,}(electron\.app\.[^\s]+)\s+REG_SZ\s+(.*)$/.exec(line);
    if (!m) continue;
    const name = m[1];
    const data = m[2].trim().replace(/^"|"$/g, '');
    if (!data.toLowerCase().includes('netrepair')) continue;
    if (fs.existsSync(data)) continue;
    spawnSync('reg', ['delete', AUTOSTART_RUN, '/v', name, '/f'], { windowsHide: true });
    removed++;
  }
  return removed;
}

// 默认开启；用户显式关闭过（autoStart === false）则尊重
function autostartOpenMarker() {
  return path.join(app.getPath('appData'), 'safe-center', 'autostart-open.on');
}

function autostartTarget() {
  try {
    const stub = path.join(path.dirname(process.execPath), '安全卫士托盘.exe');
    if (app.isPackaged && fs.existsSync(stub)) return stub;
  } catch (e) {}
  return process.execPath;
}

function syncAutostart() {
  if (!app.isPackaged) return;
  const s = readSettings();
  const want = s.autoStart !== false;
  const removed = cleanStaleAutostart();
  if (removed) logLine('INFO', 'autostart cleaned stale entries: ' + removed);
  if (want) {
    if (!readAutostart() || true) {
      // 每次启动都重写，保证路径跟着版本走
      writeAutostart(true);
      logLine('INFO', 'autostart set -> ' + autostartTarget());
    }
  } else {
    writeAutostart(false);
  }
}

/**
 * 自启状态自检：给设置页一个能看懂的结论，而不是只有一个开关。
 * 返回 { enabled, target, targetExists, approved, trayRunning, hint }
 *   approved: enabled / disabled（被任务管理器"启动"页关掉）/ unknown
 */
function autostartState() {
  const target = autostartTarget();
  const state = {
    enabled: false,
    target,
    targetExists: false,
    approved: 'unknown',
    trayRunning: false,
    hint: '',
  };
  try { state.targetExists = fs.existsSync(target); } catch (e) {}

  const q = spawnSync('reg', ['query', AUTOSTART_RUN, '/v', AUTOSTART_NAME], { windowsHide: true, encoding: 'utf8' });
  state.enabled = q.status === 0;

  // Windows 的"启动应用"开关存在 StartupApproved 里：首字节 2/6 表示被禁用
  const approvedKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
  const a = spawnSync('reg', ['query', approvedKey, '/v', AUTOSTART_NAME], { windowsHide: true, encoding: 'utf8' });
  if (a.status === 0) {
    const m = /REG_BINARY\s+([0-9A-Fa-f]{2})/.exec(String(a.stdout));
    if (m) {
      const first = parseInt(m[1], 16);
      state.approved = (first === 2 || first === 6) ? 'disabled' : 'enabled';
    }
  } else {
    state.approved = 'enabled'; // 没有这个值表示从未被禁用
  }

  try {
    const out = spawnSync('tasklist', ['/FI', 'IMAGENAME eq 安全卫士托盘.exe'], { windowsHide: true, encoding: 'utf8' });
    state.trayRunning = /安全卫士托盘\.exe/i.test(String(out.stdout || ''));
  } catch (e) {}

  if (!state.enabled) state.hint = '启动项未写入';
  else if (!state.targetExists) state.hint = '启动项指向的程序不存在';
  else if (state.approved === 'disabled') state.hint = '被 Windows 的「启动应用」开关禁用了';
  else state.hint = '';
  return state;
}

ipcMain.handle('autostartStatus', async () => autostartState());

ipcMain.handle('autostartRepair', async () => {
  // 1) 重写 Run 值；2) 清掉 StartupApproved 里的"已禁用"标记；3) 立刻拉起托盘
  writeAutostart(true);
  spawnSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
    '/v', AUTOSTART_NAME, '/f'], { windowsHide: true });
  const target = autostartTarget();
  try {
    if (fs.existsSync(target)) {
      const p = spawn(target, [], { detached: true, stdio: 'ignore', windowsHide: true });
      p.unref();
    }
  } catch (e) {}
  logLine('INFO', 'autostart repair -> ' + target);
  return autostartState();
});
let dragTimer = null;
let dragOrigin = null;

function stopWindowDrag() {
  if (dragTimer) { clearInterval(dragTimer); dragTimer = null; }
  dragOrigin = null;
}

ipcMain.on('win-drag-start', () => {
  if (!win || win.isDestroyed()) return;
  if (dragTimer) return;
  try {
    const [wx, wy] = win.getPosition();
    const cur = screen.getCursorScreenPoint();
    dragOrigin = { wx, wy, cx: cur.x, cy: cur.y };
    dragTimer = setInterval(() => {
      if (!win || win.isDestroyed() || !dragOrigin) return stopWindowDrag();
      const p = screen.getCursorScreenPoint();
      const nx = dragOrigin.wx + (p.x - dragOrigin.cx);
      const ny = dragOrigin.wy + (p.y - dragOrigin.cy);
      if (Number.isFinite(nx) && Number.isFinite(ny)) win.setPosition(nx, ny);
    }, 8);
  } catch (e) {
    stopWindowDrag();
  }
});

ipcMain.on('win-drag-end', () => stopWindowDrag());

/* ---------------- 进程 / 服务管理 ---------------- */
function auditSys(action, target, res) {
  try {
    const dir = logDir();
    fs.mkdirSync(dir, { recursive: true });
    let detail = '';
    if (res && res.steps) {
      detail = res.steps.map(s => `${s.action}:${s.target}=${s.ok ? 'ok' : 'fail(' + s.msg + ')'}`).join(' | ');
    } else if (res) {
      detail = `ok=${res.ok} ${res.error || ''} ${res.name || ''}`.trim();
    }
    const line = `[${new Date().toISOString()}] ${action} ${target} => ${detail}\r\n`;
    fs.appendFileSync(path.join(dir, 'sys-audit.log'), line, 'utf8');
  } catch (e) {}
}

ipcMain.handle('procList', async () => callDirect(['--proclist']));

ipcMain.handle('procKill', async (event, pid) => {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 4) return { ok: false, error: 'BAD_PID', detail: 'PID 不合法或属于系统关键进程' };
  let res = await callDirect(['--prockill', String(id)]);
  if (res && res.error === 'NEED_ADMIN') res = await callElevated(['--prockill', String(id)]);
  auditSys('kill', id, res);
  logLine('INFO', 'prockill ' + id + ' -> ' + JSON.stringify(res && res.ok));
  return res;
});

ipcMain.handle('svcList', async () => callDirect(['--svclist']));

ipcMain.handle('svcCtl', async (event, spec) => {
  const s = String(spec || '').trim();
  // 只允许 "动作:服务名[=参数]" 用 | 连接，避免把任意参数透传给后端
  const item = /^(start|stop|restart|starttype):[A-Za-z0-9_.\\-]+(=([a-z-]+))?$/;
  const parts = s.split('|');
  if (!s || parts.length > 20 || !parts.every(p => item.test(p))) {
    return { ok: false, error: 'BAD_SPEC', steps: [] };
  }
  const res = await callElevated(['--svcctl', s]);
  auditSys('svcctl', s, res);
  logLine('INFO', 'svcctl ' + s + ' -> ' + JSON.stringify(res && res.ok));
  return res;
});

/* ---------------- 设备清单：持久化 / 导出 / 上传 / 定时巡检 ---------------- */
const DEVICES_FILE = path.join(app.getPath('userData'), 'netdevices.json');

function loadDeviceBook() {
  try {
    const raw = fs.readFileSync(DEVICES_FILE, 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(raw);
    return (j && j.devices) || [];
  } catch (e) { return []; }
}

function saveDeviceBook(devices) {
  try {
    fs.mkdirSync(path.dirname(DEVICES_FILE), { recursive: true });
    fs.writeFileSync(DEVICES_FILE, JSON.stringify({ devices, updated: new Date().toISOString() }, null, 2), 'utf8');
  } catch (e) { logLine('ERROR', 'saveDeviceBook: ' + e.message); }
}

// 合并扫描结果，返回本次新出现的设备
function mergeDevices(scanItems) {
  const book = loadDeviceBook();
  const byMac = new Map();
  const byIp = new Map();
  book.forEach((d, i) => { if (d.mac) byMac.set(d.mac, i); byIp.set(d.ip, i); });

  const now = new Date().toISOString();
  const added = [];

  for (const it of (scanItems || [])) {
    if (!it.mac && !it.ip) continue;
    let idx = it.mac ? byMac.get(it.mac) : undefined;
    if (idx === undefined) idx = byIp.get(it.ip);

    if (idx === undefined) {
      const rec = {
        ip: it.ip, mac: it.mac || '', name: it.name || '',
        firstSeen: now, lastSeen: now, online: it.alive !== false
      };
      book.push(rec);
      if (it.mac) byMac.set(it.mac, book.length - 1);
      byIp.set(it.ip, book.length - 1);
      added.push(rec);
    } else {
      const rec = book[idx];
      rec.ip = it.ip;
      if (it.mac) rec.mac = it.mac;
      if (it.name) rec.name = it.name;
      rec.lastSeen = now;
      rec.online = it.alive !== false;
    }
  }
  // 本次未出现的标记为离线
  const seenIps = new Set((scanItems || []).map(x => x.ip));
  book.forEach(d => { if (!seenIps.has(d.ip)) d.online = false; });

  saveDeviceBook(book);
  return { book, added };
}

function toCsv(devices) {
  const head = 'IP,MAC,名称,在线,首次发现,最后发现';
  const rows = devices.map(d => [
    d.ip, d.mac || '', (d.name || '').replace(/,/g, ' '),
    d.online ? '是' : '否', d.firstSeen || '', d.lastSeen || ''
  ].join(','));
  return '\uFEFF' + head + '\n' + rows.join('\n');
}

ipcMain.handle('deviceBook', async () => ({ devices: loadDeviceBook() }));

ipcMain.handle('deviceExport', async (event, format) => {
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: '导出设备清单',
    defaultPath: '设备清单-' + new Date().toISOString().slice(0, 10) + (format === 'csv' ? '.csv' : '.json'),
    filters: format === 'csv' ? [{ name: 'CSV', extensions: ['csv'] }] : [{ name: 'JSON', extensions: ['json'] }]
  });
  if (canceled || !filePath) return { ok: false, cancelled: true };
  const devices = loadDeviceBook();
  const content = format === 'csv' ? toCsv(devices)
    : JSON.stringify({ devices, exported: new Date().toISOString() }, null, 2);
  fs.writeFileSync(filePath, content, 'utf8');
  logLine('INFO', 'deviceExport ' + filePath + ' (' + devices.length + ')');
  return { ok: true, path: filePath, count: devices.length };
});

// WebDAV / HTTP PUT 上传（走 Node，天然支持 HTTPS 与各种认证）
function httpPutJson(url, body, user, pass) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ ok: false, error: 'URL 格式不正确' }); }
    const mod = u.protocol === 'https:' ? require('https') : require('http');
    const buf = Buffer.from(body, 'utf8');
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length
    };
    if (user) headers.Authorization = 'Basic ' + Buffer.from(user + ':' + pass, 'utf8').toString('base64');

    const req = mod.request({
      method: 'PUT',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      headers,
      timeout: 60000
    }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d.toString(); });
      res.on('end', () => {
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          bytes: buf.length,
          detail: text.slice(0, 200)
        });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: '连接超时' }); });
    req.write(buf);
    req.end();
  });
}

ipcMain.handle('deviceUpload', async (event, cfg) => {
  const c = cfg || {};
  if (!c.url) return { ok: false, error: 'NO_URL' };
  // 设备清单含主机名 + 全网 MAC，禁止明文 HTTP 外发
  let parsed = null;
  try { parsed = new URL(String(c.url)); } catch (e) { return { ok: false, error: 'BAD_URL' }; }
  if (parsed.protocol !== 'https:') return { ok: false, error: '仅支持 HTTPS 上传（避免设备清单被明文嗅探）' };
  const payload = JSON.stringify({
    devices: loadDeviceBook(),
    uploaded: new Date().toISOString(),
    machine: os.hostname()
  }, null, 2);
  const res = await httpPutJson(c.url, payload, c.user || '', c.pass || '');
  logLine('INFO', 'deviceUpload -> ok=' + res.ok + ' status=' + (res.status || res.error));
  return res;
});

let netScanTimer = null;
function applyNetScanSchedule() {
  if (netScanTimer) { clearInterval(netScanTimer); netScanTimer = null; }
  const s = readSettings();
  const interval = Number(s.netScanInterval || 0);
  if (interval < 30000) return;
  netScanTimer = setInterval(async () => {
    try {
      const r = await callDirect(['--lanscan']);
      if (!r || !r.items) return;
      const { added } = mergeDevices(r.items);
      if (added.length && Notification.isSupported()) {
        new Notification({
          title: '发现新设备',
          body: added.slice(0, 3).map(d => d.ip + (d.mac ? ' / ' + d.mac : '')).join('\n')
        }).show();
      }
      if (win && !win.isDestroyed()) win.webContents.send('net-devices-updated', { added: added.length });
    } catch (e) { logLine('ERROR', 'net scan timer: ' + e.message); }
  }, interval);
  logLine('INFO', 'net scan schedule = ' + interval + 'ms');
}

ipcMain.handle('lanScan', async (event, opts) => {
  const deep = !!(opts && opts.deep);
  const r = await callDirect(deep ? ['--lanscan', 'deep'] : ['--lanscan']);
  if (r && r.items) {
    const { added } = mergeDevices(r.items);
    r.added = added.length;
  }
  return r;
});

ipcMain.handle('vulnScan', async (event, ip) => callDirect(['--vulnscan', String(ip || '')]));
ipcMain.handle('resetWindowBounds', async () => {
  writeSettings({ windowBounds: { width: 960, height: 640, x: null, y: null } });
  if (win && !win.isDestroyed()) {
    win.setSize(960, 640);
    win.center();
  }
  logLine('INFO', 'window bounds reset to 960x640');
  return { ok: true, width: 960, height: 640 };
});

ipcMain.handle('secAudit', async () => callDirect(['--secaudit']));
ipcMain.handle('harden', async (event, action) => {
  const act = String(action || 'all');
  const res = await callElevated(['--harden', act]);
  logLine('INFO', 'harden ' + act + ' -> ' + JSON.stringify(res && res.ok));
  return res;
});
ipcMain.handle('speedTest', async (event, opts) => {
  const down = String((opts && opts.down) || 10);
  const up = String((opts && opts.up) || 0);
  return callDirect(['--speedtest', down, up]);
});
ipcMain.handle('netPorts', async () => callDirect(['--ports']));
ipcMain.handle('netWifi', async () => callDirect(['--wifi']));
ipcMain.handle('wakeOnLan', async (event, mac) => callDirect(['--wol', String(mac || '')]));

ipcMain.handle('bigFiles', async (event, opts) => {
  const minMB = String((opts && opts.minMB) || 500);
  const drive = String((opts && opts.drive) || 'C:');
  const res = await callStreaming(['--bigfiles', minMB, drive, '150'], (p) => {
    try { event.sender.send('big-progress', p); } catch (e) {}
  }, { type: 'bigfiles', label: '大文件扫描（' + drive + '，>' + minMB + 'MB）', timeoutMs: 300000 });
  // 给每个文件附上风险分类（可清理 / 谨慎 / 保留 + 一句话后果），渲染层直接展示
  if (res && Array.isArray(res.items)) {
    const out = bigfileRules.classifyAll(res.items);
    return Object.assign({}, res, { items: out.items, counts: out.counts });
  }
  return res;
});

ipcMain.handle('listDrives', async () => {
  const out = [];
  for (const d of ['C:', 'D:', 'E:', 'F:', 'G:', 'H:', 'I:', 'J:']) {
    try { if (fs.existsSync(d + '\\')) out.push(d); } catch (e) {}
  }
  return out;
});

ipcMain.handle('showInFolder', async (event, p) => {
  try { shell.showItemInFolder(String(p || '')); return true; } catch (e) { return false; }
});

/* ---------------- 大文件清理（移到回收站，可还原） ---------------- */
ipcMain.handle('trashFiles', async (event, paths) => {
  const all = Array.isArray(paths) ? paths : [];
  const list = all.slice(0, 300);
  const result = { ok: true, deleted: 0, bytes: 0, failed: [], truncated: all.length > list.length };

  for (const raw of list) {
    try {
      // 解掉 \\?\ / 8.3 / junction 之后再判系统目录：旧实现只做字符串前缀比较，可被绕过
      const abs = realWinPath(raw);
      if (isProtectedPath(abs)) {
        result.failed.push({ path: abs, error: '系统/程序目录，已拒绝' });
        continue;
      }
      const st = fs.lstatSync(abs);
      if (!st.isFile()) { result.failed.push({ path: abs, error: '不是普通文件' }); continue; }
      await shell.trashItem(abs);          // 走回收站，误删可还原
      result.deleted += 1;
      result.bytes += st.size;
    } catch (e) {
      result.failed.push({ path: String(raw), error: e.message });
    }
  }
  result.ok = result.failed.length === 0;
  logLine('INFO', `trashFiles deleted=${result.deleted}/${list.length} bytes=${result.bytes} failed=${result.failed.length} truncated=${result.truncated}`);
  auditSys('trash', String(list.length), { ok: result.ok, error: result.failed.length ? result.failed[0].error : '', name: result.deleted + ' 个文件' });
  return result;
});

ipcMain.handle('estimate', async (event, id) => {
  logLine('INFO', 'estimate ' + id);
  return callDirect(['--estimate', String(id || '')]);
});



/* ---------------- 共享（SMB）/ 用户 / 凭据 ---------------- */
// 这些模块涉及的系统对象（共享、会话、ACL、凭据、本地账户）用 PS 批处理产出 JSON；
// 脚本放在 app/ps/*.ps1，运行时复制到管理员专属目录执行，避免把大段 PS 塞进 JS。
function psScript(name) { return path.join(__dirname, 'ps', name); }
function tmpName(ext) { return path.join(os.tmpdir(), `nr-${Date.now()}-${Math.random().toString(16).slice(2, 7)}.${ext}`); }

// 运行脚本，把 -Out 写到 outFile；返回退出码
// taskId（可选）：登记到任务中心后，可被“取消”杀掉这个 powershell 子进程
async function runPS(name, args, elevated, outFile, taskId) {
  // 管理员专属脚本目录只准备一次（icacls 要 2s+，不能每条都跑）
  const scriptDir = await ensureScriptDir();
  return new Promise((resolve) => {
    let script;
    try { script = fs.readFileSync(psScript(name), 'utf8').replace(/^\uFEFF/, ''); }
    catch (e) { return resolve(-1); }
    // wrapper 写在管理员专属目录（SYSTEM + Administrators），%TEMP% 路径可预测且同用户可写，
    // 旧实现存在“先写脚本、再 UAC 执行”的 TOCTOU。
    const wrapper = path.join(scriptDir, `nr-${Date.now()}-${Math.random().toString(16).slice(2, 7)}.ps1`);
    try {
      // 目标脚本内容内联进 wrapper，避免 asar 路径无法被 powershell 直接读取
      const code = script + "\n";
      const invoke = `& { ${code} } ${(args || []).map(psArg).join(' ')} -Out ${psQuote(outFile)}`;
      fs.writeFileSync(wrapper, '\uFEFF' + invoke, 'utf8');
    } catch (e) { return resolve(-1); }
    const done = (code) => { try { fs.unlinkSync(wrapper); } catch (e) {} resolve(code); };
    let child;
    if (elevated) {
      const inner = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + psQuote(wrapper);
      const cmd = "$ErrorActionPreference='Stop'; try { $p = Start-Process -FilePath 'powershell.exe' -ArgumentList " + psQuote(inner) + " -Verb RunAs -PassThru -Wait -WindowStyle Hidden; exit $p.ExitCode } catch { exit 1223 }";
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true });
    } else {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapper], { windowsHide: true });
    }
    child.on('error', () => done(-1));
    child.on('close', (code) => done(code));
    if (taskId) {
      // 提权分支杀掉的只是外层 launcher，Start-Process 拉起的进程还在跑 → 标记不可取消
      if (elevated) taskAttach(taskId, null);
      else taskAttach(taskId, () => { try { child.kill(); } catch (e) {} });
    }
  });
}

async function runPSJson(name, args, elevated, meta) {
  const out = tmpName('json');
  const taskId = meta ? taskStart(meta) : null;
  if (taskId) taskUpdate(taskId, { message: '正在执行 ' + name });
  const code = await runPS(name, args, elevated, out, taskId);
  let data = null;
  try { data = JSON.parse(fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '')); } catch (e) {}
  try { fs.unlinkSync(out); } catch (e) {}
  if (code === 1223) {
    if (taskId) taskSettle(taskId, { ok: false, error: 'UAC_CANCELLED（用户取消授权）' });
    return { error: 'UAC_CANCELLED' };
  }
  const result = data || { error: 'PS_NO_RESULT', code };
  if (taskId) {
    if (data && data.ok !== false) taskSettle(taskId, { ok: true, result: taskSummaryOf(data) });
    else taskSettle(taskId, { ok: false, error: result.error ? String(result.error) + '（退出码 ' + code + '）' : '退出码 ' + code });
  }
  return result;
}

/** 直接 runPS 的写法（导出类）也要进任务中心：包一层。 */
async function runPSWithTask(name, args, elevated, outFile, meta) {
  const taskId = taskStart(meta);
  try {
    const code = await runPS(name, args, elevated, outFile, taskId);
    if (taskId) {
      if (code === 0) taskSettle(taskId, { ok: true });
      else if (code === 1223) taskSettle(taskId, { ok: false, error: 'UAC_CANCELLED（用户取消授权）' });
      else taskSettle(taskId, { ok: false, error: '退出码 ' + code });
    }
    return code;
  } catch (e) {
    if (taskId) taskSettle(taskId, { ok: false, error: e.message });
    throw e;
  }
}

function writeReq(obj) {
  const f = tmpName('json');
  fs.writeFileSync(f, JSON.stringify(obj), 'utf8');
  return f;
}

ipcMain.handle('smbStatus', async () => runPSJson('smb-status.ps1', [], false));

ipcMain.handle('smbAction', async (event, req) => {
  const rf = writeReq(req || {});
  const r = await runPSJson('smb-action.ps1', ['-Json', rf], true);
  try { fs.unlinkSync(rf); } catch (e) {}
  auditSys('smb', String((req || {}).action || ''), { ok: !!(r && r.ok), error: (r && r.msg) || '', name: String((req || {}).name || (req || {}).target || '') });
  return r;
});

/* ---------------- 加解密工作台（Node crypto） ---------------- */
const crypto = require('crypto');
const kdf = require('./crypt/kdf');
const rsa = require('./crypt/rsa');
const sm4 = require('./crypt/sm4');
const cryptojs = require('./crypt/cryptojs');
const sm2 = require('./crypt/sm2');
const rsaCheck = require('./crypt/rsa-check');
const schemes = require('./crypt/schemes');

function decodeKey(value, enc) {
  const v = String(value || '');
  if (!v) return Buffer.alloc(0);
  if (enc === 'hex') return Buffer.from(v.replace(/\s+/g, ''), 'hex');
  if (enc === 'base64') return Buffer.from(v, 'base64');
  return Buffer.from(v, 'utf8');
}

function cipherName(kind, mode, keyLen) {
  const bits = { 8: '64', 16: '128', 24: '192', 32: '256' }[keyLen];
  if (kind === 'aes') {
    if (![16, 24, 32].includes(keyLen)) throw new Error('AES key 必须是 16/24/32 字节');
    return 'aes-' + (keyLen * 8) + '-' + mode;
  }
  if (kind === 'sm4') {
    if (keyLen !== 16) throw new Error('SM4 key 必须是 16 字节');
    return 'sm4-' + mode;
  }
  if (kind === 'des') {
    if (keyLen !== 8) throw new Error('DES key 必须是 8 字节');
    return 'des-' + mode;
  }
  if (kind === '3des') {
    if (keyLen !== 24) throw new Error('3DES key 必须是 24 字节');
    return 'des-ede3-' + mode;
  }
  throw new Error('未知算法 ' + kind + ' ' + bits);
}

function applyStep(buf, step) {
  const s = step || {};
  const type = String(s.type || '');
  const dir = String(s.dir || 'decode');
  if (type === 'b64') return Buffer.from(dir === 'encode' ? buf.toString('base64') : Buffer.from(buf.toString('utf8'), 'base64'));
  if (type === 'hex') return Buffer.from(dir === 'encode' ? buf.toString('hex') : Buffer.from(buf.toString('utf8'), 'hex'));
  if (type === 'url') {
    const txt = buf.toString('utf8');
    return Buffer.from(dir === 'encode' ? encodeURIComponent(txt) : decodeURIComponent(txt), 'utf8');
  }
  if (type === 'hash') {
    return crypto.createHash(String(s.alg || 'sha256')).update(buf).digest();
  }
  if (type === 'hmac') {
    const key = decodeKey(s.key, s.keyEnc);
    return crypto.createHmac(String(s.alg || 'sha256'), key).update(buf).digest();
  }
  if (type === 'sm2') {
    const userId = String(s.userId || '1234567812345678');
    const mode = String(s.sm2Mode || 'C1C3C2');
    if (dir === 'verify') {
      const sig = Buffer.from(String(s.signature || ''), s.sigEnc === 'hex' ? 'hex' : 'base64');
      const ok = sm2.verify(buf.toString('utf8'), String(s.publicKey || ''), sig, { userId });
      return Buffer.from(ok ? 'verified' : 'invalid', 'utf8');
    }
    if (dir === 'sign') {
      return sm2.sign(buf.toString('utf8'), String(s.privateKey || ''), { userId });
    }
    if (dir === 'encrypt') {
      return sm2.encrypt(buf, String(s.publicKey || ''), { mode });
    }
    if (dir === 'decrypt') {
      return sm2.decrypt(buf.toString('hex'), String(s.privateKey || ''), { mode });
    }
    throw new Error('未知 SM2 方向 ' + dir);
  }

  if (type === 'rsa') {
    const key = String(s.key || '');
    if (!key) throw new Error('RSA 需要 PEM 密钥');
    const padding = s.padding === 'oaep' ? 'oaep' : 'pkcs1';
    const oaepHash = s.oaepHash || 'sha256';
    if (dir === 'encrypt') return rsa.publicEncrypt(key, buf, { padding, oaepHash });
    if (dir === 'decrypt') return rsa.privateDecrypt(key, buf, { padding, oaepHash });
    if (dir === 'sign') return rsa.sign(key, buf, { hash: s.hash || 'sha256' });
    if (dir === 'verify') {
      const ok = rsa.verify(key, buf, Buffer.from(String(s.signature || ''), 'base64'), { hash: s.hash || 'sha256' });
      return Buffer.from(ok ? 'verified' : 'invalid', 'utf8');
    }
    throw new Error('未知 RSA 方向 ' + dir);
  }
  if (['aes', 'des', '3des', 'sm4'].includes(type)) {
    const mode = String(s.mode || 'cbc').toLowerCase();
    const defaultKeyLen = type === 'aes' ? 32 : type === 'sm4' ? 16 : type === 'des' ? 8 : 24;
    let key;
    let iv = null;
    if (s.keySource === 'kdf') {
      const ivLen = mode === 'ecb' ? 0 : (mode === 'gcm' ? 12 : 16);
      const derived = kdf.derive({
        algo: s.kdfAlgo || 'evp-md5',
        password: String(s.password || ''),
        salt: decodeKey(s.salt, s.saltEnc || 'utf8'),
        iterations: Number(s.iterations) || 100000,
        keyLen: defaultKeyLen,
        ivLen
      });
      key = derived.key;
      iv = ivLen ? derived.iv : null;
    } else {
      key = decodeKey(s.key, s.keyEnc);
      iv = mode === 'ecb' ? null : decodeKey(s.iv, s.ivEnc);
    }

    if (type === 'sm4') {
      if (mode !== 'cbc' && mode !== 'ecb') throw new Error('SM4 只支持 CBC/ECB');
      const pad = s.padding === 'none' ? 'none' : 'pkcs7';
      if (mode === 'cbc' && (!iv || iv.length !== 16)) throw new Error('SM4-CBC 需要 16 字节 IV');
      return dir === 'encrypt'
        ? (mode === 'cbc' ? sm4.encryptCBC(key, iv, buf, { padding: pad }) : sm4.encryptECB(key, buf, { padding: pad }))
        : (mode === 'cbc' ? sm4.decryptCBC(key, iv, buf, { padding: pad }) : sm4.decryptECB(key, buf, { padding: pad }));
    }

    const name = cipherName(type, mode, key.length);
    if (!crypto.getCiphers().includes(name)) throw new Error('当前 Node/OpenSSL 不支持 ' + name);
    const opts = {};
    if (mode !== 'ecb' && iv) opts.iv = iv;
    const c = dir === 'encrypt' ? crypto.createCipheriv(name, key, iv, opts) : crypto.createDecipheriv(name, key, iv, opts);
    if (mode === 'gcm' && dir === 'decrypt' && s.authTag) c.setAuthTag(decodeKey(s.authTag, s.authTagEnc || 'hex'));
    if (mode === 'gcm' && s.aad) c.setAAD(Buffer.from(String(s.aad), 'utf8'));
    if (s.padding === 'none') c.setAutoPadding(false);
    let out = Buffer.concat([c.update(buf), c.final()]);
    if (mode === 'gcm' && dir === 'encrypt') out = Buffer.concat([out, c.getAuthTag()]);
    return out;
  }
  throw new Error('未知步骤类型 ' + type);
}

function runPipeline(input, inputEnc, steps) {
  let buf;
  if (inputEnc === 'base64') buf = Buffer.from(String(input || ''), 'base64');
  else if (inputEnc === 'hex') buf = Buffer.from(String(input || '').replace(/\s+/g, ''), 'hex');
  else buf = Buffer.from(String(input || ''), 'utf8');
  for (const step of steps || []) { if (step && step.enabled === false) continue; buf = applyStep(buf, step); }
  return buf;
}

function formatOut(buf, enc) {
  if (enc === 'base64') return buf.toString('base64');
  if (enc === 'hex') return buf.toString('hex');
  return buf.toString('utf8');
}

ipcMain.handle('cryptRun', async (event, req) => {
  try {
    const r = req || {};
    const buf = runPipeline(r.input, r.inputEnc, r.steps);
    return { ok: true, output: formatOut(buf, r.outputEnc || 'utf8'), size: buf.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('cryptVerify', async (event, req) => {
  try {
    const r = req || {};
    const buf = runPipeline(r.plain, r.inputEnc, r.steps);
    const got = formatOut(buf, r.expectedEnc || 'utf8');
    const expected = String(r.expected || '');
    const norm = (x) => String(x).replace(/\s+/g, '');
    const a = norm(got), b = norm(expected);
    let diff = -1;
    if (a !== b) {
      const n = Math.min(a.length, b.length);
      for (let i = 0; i < n; i++) { if (a[i] !== b[i]) { diff = i; break; } }
      if (diff < 0) diff = n;
    }
    return { ok: true, output: got, match: a === b, gotLen: got.length, expLen: expected.length, diff };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('schemeExportFile', async (event, req) => {
  const r = await dialog.showSaveDialog(win, {
    title: '导出加解密方案',
    defaultPath: path.join(app.getPath('documents'), String((req || {}).name || '加解密方案') + '.json'),
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  try { fs.writeFileSync(r.filePath, String((req || {}).json || '{}'), 'utf8'); }
  catch (e) { return { ok: false, msg: e.message }; }
  return { ok: true, file: r.filePath };
});

ipcMain.handle('schemeImportFile', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '导入加解密方案',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
  try {
    const text = fs.readFileSync(r.filePaths[0], 'utf8');
    const parsed = schemes.fromImportBundle(text);
    return { ok: true, schemes: parsed.schemes, version: parsed.version, file: r.filePaths[0] };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('rsaInspect', async (event, req) => {
  try { return Object.assign({ ok: true }, rsaCheck.inspectKey(String((req || {}).pem || ''))); }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('rsaCompareSignature', async (event, req) => {
  try { return Object.assign({ ok: true }, rsaCheck.compareSignature(req || {})); }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('rsaExplain', async () => ({ ok: true, text: rsaCheck.explainEncryptionRandomness(), reencrypt: rsaCheck.canReencryptMatch('pkcs1') }));

ipcMain.handle('cryptAutoTry', async (event, req) => {
  const r = req || {};
  const raw = String(r.ciphertext || '').trim();
  if (!raw) return { ok: false, error: '请输入密文' };

  function decodeCt(s) {
    const out = [];
    const clean = s.replace(/\s+/g, '');
    try {
      const b = Buffer.from(clean, 'base64');
      if (b.length >= 8) out.push({ enc: 'base64', buf: b });
    } catch (e) {}
    if (/^[0-9a-fA-F]+$/.test(clean) && clean.length % 2 === 0) {
      out.push({ enc: 'hex', buf: Buffer.from(clean, 'hex') });
    }
    if (s.startsWith('Salted__')) {
      try { out.push({ enc: 'openssl', buf: Buffer.from(s, 'binary') }); } catch (e) {}
    }
    return out;
  }

  function printable(b) {
    if (!b || !b.length) return 0;
    let ok = 0;
    for (let i = 0; i < b.length; i++) {
      const c = b[i];
      if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || c >= 0xC0) ok++;
    }
    return ok / b.length;
  }

  function tryOne(data, key, iv, type, mode, padding) {
    try {
      const name = type === 'sm4' ? ('sm4-' + mode)
        : ('aes-' + (key.length * 8) + '-' + mode);
      if (!crypto.getCiphers().includes(name)) return null;
      const d = crypto.createDecipheriv(name, key, mode === 'ecb' ? null : iv);
      if (padding === 'none') d.setAutoPadding(false);
      const out = Buffer.concat([d.update(data), d.final()]);
      const score = printable(out);
      if (score < 0.75) return null;
      let text = out.toString('utf8');
      if (!text || text.includes('\uFFFD')) return null;
      let json = false;
      try { JSON.parse(text); json = true; } catch (e) {}
      return { text: text.slice(0, 400), size: out.length, score: Math.round(score * 100) + (json ? 50 : 0), json };
    } catch (e) { return null; }
  }

  const keys = [];
  (r.keys || []).forEach((k, i) => {
    const b64 = String(k || '');
    if (!b64) return;
    try {
      const buf = Buffer.from(b64, 'base64');
      if ([8, 16, 24, 32].includes(buf.length)) keys.push({ label: '探针 key #' + (i + 1), buf });
    } catch (e) {}
  });
  const ivs = [];
  (r.ivs || []).forEach((v, i) => {
    const b64 = String(v || '');
    if (!b64) return;
    try {
      const buf = Buffer.from(b64, 'base64');
      if (buf.length === 8 || buf.length === 12 || buf.length === 16) ivs.push({ label: '探针 iv #' + (i + 1), buf });
    } catch (e) {}
  });

  const results = [];
  const cts = decodeCt(raw);
  for (const ct of cts) {
    for (const k of keys) {
      const types = [];
      if (k.buf.length === 16) types.push('aes', 'sm4');
      if (k.buf.length === 24 || k.buf.length === 32) types.push('aes');
      for (const type of types) {
        const modes = type === 'sm4' ? ['cbc', 'ecb'] : ['cbc', 'ecb', 'ctr'];
        for (const mode of modes) {
          const ivCands = [{ label: '零 IV', buf: Buffer.alloc(16) }].concat(ivs.filter(v => v.buf.length === 16));
          // 常见“IV 拼在密文前面”的格式
          if (ct.buf.length > 16) {
            ivCands.push({ label: '密文前 16 字节作 IV', buf: ct.buf.subarray(0, 16), split: true });
          }
          for (const ivc of ivCands) {
            const data = ivc.split ? ct.buf.subarray(16) : ct.buf;
            for (const padding of ['auto', 'none']) {
              const r2 = tryOne(data, k.buf, ivc.buf, type, mode, padding);
              if (r2) results.push({ alg: type.toUpperCase() + '-' + k.buf.length * 8 + '-' + mode.toUpperCase(), type, mode, padding, key: k.label, keyB64: k.buf.toString('base64'), iv: ivc.label, ivB64: ivc.buf.toString('base64'), enc: ct.enc, plaintext: r2.text, size: r2.size, score: r2.score, json: r2.json });
            }
          }
        }
      }
    }
  }
  results.sort((a, b) => b.score - a.score);
  const seen = new Set();
  const top = results.filter(x => { const k = x.alg + x.key + x.iv + x.plaintext; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 10);
  logLine('INFO', 'cryptAutoTry -> ' + top.length + ' 个候选（keys=' + keys.length + ' ivs=' + ivs.length + '）');
  return { ok: true, count: top.length, results: top, keys: keys.length, ivs: ivs.length };
});

ipcMain.handle('cryptojsStep', async (event, req) => {
  try {
    const r = cryptojs.buildKdfStep({
      passphrase: String((req || {}).passphrase || ''),
      ciphertextB64: String((req || {}).ciphertextB64 || ''),
      mode: String((req || {}).mode || 'cbc').toLowerCase()
    });
    return { ok: true, step: r.step, ciphertextB64: r.ciphertextB64, saltHex: r.saltHex };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('cryptCiphers', async () => {
  const list = crypto.getCiphers();
  return {
    aes: list.filter((c) => c.startsWith('aes-')),
    des: list.filter((c) => c.startsWith('des-')),
    sm4: list.filter((c) => c.startsWith('sm4-')),
    hashes: crypto.getHashes().filter((h) => ['md5', 'sha1', 'sha256', 'sha512', 'sm3'].includes(h))
  };
});

/* ---------------- 抓包 / 加密探针（Chrome 风格外壳 + webview + CDP） ---------------- */
let capWin = null;
let capProbeOn = true;
let capPendingInit = null;

function capHome() {
  try {
    const s = readSettings();
    if (s && s.capHome) return String(s.capHome);
  } catch (e) {}
  return 'https://www.hao123.com/';
}

const DEFAULT_BOOKMARKS = [
  { title: 'hao123', url: 'https://www.hao123.com/' },
  { title: '百度', url: 'https://www.baidu.com/' },
  { title: '必应', url: 'https://cn.bing.com/' },
  { title: '淘宝', url: 'https://www.taobao.com/' },
  { title: '京东', url: 'https://www.jd.com/' },
  { title: '知乎', url: 'https://www.zhihu.com/' },
  { title: 'GitHub', url: 'https://github.com/' }
];

function capBookmarks() {
  let list = null;
  try { const s = readSettings(); if (Array.isArray(s.capBookmarks)) list = s.capBookmarks; } catch (e) {}
  return { home: capHome(), list: list || DEFAULT_BOOKMARKS };
}

function capFaviconFile() {
  return path.join(app.getPath('userData'), 'favicons.json');
}

function readFavicons() {
  try { return JSON.parse(fs.readFileSync(capFaviconFile(), 'utf8')); } catch (e) { return {}; }
}

function writeFavicons(map) {
  try { fs.writeFileSync(capFaviconFile(), JSON.stringify(map, null, 2), 'utf8'); } catch (e) {}
}

ipcMain.handle('cap-favicons-get', async () => readFavicons());

ipcMain.handle('cap-favicon-set', async (event, req) => {
  const host = String((req || {}).host || '').trim();
  const url = String((req || {}).url || '').trim();
  if (!host || !url) return readFavicons();
  const map = readFavicons();
  map[host] = url;
  writeFavicons(map);
  return map;
});

ipcMain.handle('cap-open-devtools', async (event, req) => {
  const id = Number((req || {}).id || 0);
  if (!id) return { ok: false, msg: '标签页无效' };
  const wc = webContents.fromId(id);
  if (!wc) return { ok: false, msg: '标签页已关闭' };
  try { wc.openDevTools({ mode: 'detach' }); return { ok: true }; }
  catch (e) { return { ok: false, msg: e.message }; }
});

ipcMain.handle('cap-bookmarks-get', async () => capBookmarks());

ipcMain.handle('cap-bookmarks-set', async (event, list) => {
  const clean = (Array.isArray(list) ? list : [])
    .filter((b) => b && b.url)
    .map((b) => ({ title: String(b.title || b.url).slice(0, 40), url: String(b.url) }))
    .slice(0, 60);
  try { writeSettings({ capBookmarks: clean }); } catch (e) {}
  return clean;
});

ipcMain.handle('cap-inspect', async (event, req) => {
  const id = Number((req || {}).id || 0);
  const wc = id ? webContents.fromId(id) : null;
  if (!wc) return { ok: false };
  try {
    wc.openDevTools({ mode: 'detach' });
    setTimeout(() => { try { wc.inspectElement(Number(req.x) || 0, Number(req.y) || 0); } catch (e) {} }, 500);
    return { ok: true };
  } catch (e) { return { ok: false, msg: e.message }; }
});

ipcMain.handle('cap-bookmarks-add', async (event, req) => {
  const url = String((req || {}).url || '').trim();
  if (!url) return capBookmarks().list;
  const title = String((req || {}).title || url).slice(0, 40);
  const list = capBookmarks().list.filter((b) => b.url !== url);
  list.push({ title, url });
  try { writeSettings({ capBookmarks: list }); } catch (e) {}
  return list;
});

const capDownloads = new Map();
let capDlSeq = 0;

function capDownloadSend(payload) {
  try { if (capWin && !capWin.isDestroyed()) capWin.webContents.send('cap-download', payload); } catch (e) {}
}

function capHookDownloads() {
  if (!capWin || capWin.isDestroyed()) return;
  const ses = capWin.webContents.session;
  if (ses.__capDlHooked) return;
  ses.__capDlHooked = true;
  ses.on('will-download', (e, item) => {
    const id = 'd' + (++capDlSeq);
    capDownloads.set(id, item);
    const push = (state) => capDownloadSend({
      id, state,
      filename: item.getFilename(),
      url: item.getURL(),
      received: item.getReceivedBytes(),
      total: item.getTotalBytes(),
      path: item.getSavePath()
    });
    item.on('updated', () => push(item.isPaused() ? 'paused' : 'progress'));
    item.on('done', (ev, st) => {
      push(st === 'completed' ? 'done' : st);
      setTimeout(() => { capDownloads.delete(id); }, 60000);
    });
    push('started');
  });
}

ipcMain.handle('cap-download-action', async (event, req) => {
  const id = String((req || {}).id || '');
  const act = String((req || {}).act || '');
  const item = capDownloads.get(id);
  if (!item) return { ok: false, msg: '下载项已结束' };
  try {
    if (act === 'cancel') item.cancel();
    else if (act === 'pause') item.pause();
    else if (act === 'resume') item.resume();
    else if (act === 'open') shell.openPath(item.getSavePath());
    else if (act === 'folder') shell.showItemInFolder(item.getSavePath());
    return { ok: true };
  } catch (e) { return { ok: false, msg: e.message }; }
});

function capProbeSource() {
  try { return fs.readFileSync(path.join(__dirname, 'cap', 'probe.js'), 'utf8'); } catch (e) { return ''; }
}

function capSend(payload) {
  try { if (win && !win.isDestroyed()) win.webContents.send('cap-event', payload); } catch (e) {}
}

function capCmd(cmd, extra) {
  try { if (capWin && !capWin.isDestroyed()) capWin.webContents.send('cap-cmd', Object.assign({ cmd }, extra || {})); } catch (e) {}
}

// 给每个标签页的 webContents 挂 CDP 抓包 + 注入探针
const capAttachedTabs = new Set();

function capAttach(tabWc) {
  if (!tabWc) return;
  if (capAttachedTabs.has(tabWc.id)) return;
  capAttachedTabs.add(tabWc.id);
  const dbg = tabWc.debugger;
  try { if (!dbg.isAttached()) dbg.attach('1.3'); }
  catch (e) { logLine('ERROR', 'cap attach failed: ' + e.message); return; }
  const tabId = tabWc.id;
  dbg.on('message', async (evt, method, params) => {
    if (method === 'Network.requestWillBeSent') {
      const r = params.request || {};
      capSend({ kind: 'req', id: params.requestId, tabId, method: r.method, url: r.url, type: params.type, postData: r.postData || '', headers: r.headers || {}, ts: Date.now() });
    } else if (method === 'Network.responseReceived') {
      const r = params.response || {};
      capSend({ kind: 'res', id: params.requestId, tabId, status: r.status, mime: r.mimeType || '', headers: r.headers || {} });
    } else if (method === 'Network.loadingFinished') {
      try {
        const body = await dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId });
        const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        capSend({ kind: 'body', id: params.requestId, tabId, body: text.slice(0, 200 * 1024) });
      } catch (e) {}
    } else if (method === 'Page.frameNavigated') {
      const f = params.frame || {};
      if (!f.parentId) capSend({ kind: 'nav', tabId, url: f.url || '', title: f.name || '' });
    } else if (method === 'Runtime.consoleAPICalled') {
      const args = params.args || [];
      const first = args[0] && args[0].value;
      if (typeof first === 'string' && first.startsWith('__PROBE__')) {
        try {
          const data = JSON.parse(first.slice(9));
          capSend({ kind: 'probe', tabId, type: data.type, data: data.data, t: data.t });
        } catch (e) {}
      }
    }
  });
  (async () => {
    try {
      await dbg.sendCommand('Page.enable');
      await dbg.sendCommand('Runtime.enable');
      await dbg.sendCommand('Network.enable', { maxTotalBufferSize: 16 * 1024 * 1024, maxResourceBufferSize: 4 * 1024 * 1024 });
      if (capProbeOn) {
        const src = capProbeSource();
        if (src) {
          await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: src });
          try { tabWc.reload(); } catch (e) {}
        }
      }
      logLine('INFO', 'cap attached tab=' + tabId + ' probe=' + capProbeOn);
    } catch (e) { logLine('ERROR', 'cap enable failed: ' + e.message); }
  })();
  tabWc.once('destroyed', () => capAttachedTabs.delete(tabWc.id));
  try {
    tabWc.setWindowOpenHandler(({ url }) => { capCmd('newtab', { url }); return { action: 'deny' }; });
  } catch (e) {}
}

ipcMain.on('cap-shell-ready', () => {
  if (!capWin || capWin.isDestroyed()) return;
  const init = capPendingInit || { url: capHome(), probe: capProbeOn };
  try { capWin.webContents.send('cap-init', init); } catch (e) {}
});

ipcMain.on('cap-tab-created', (event, msg) => {
  const id = msg && msg.id;
  if (!id) return;
  const wc = webContents.fromId(id);
  if (wc) capAttach(wc);
});

/** 抓包只允许 http/https，挡掉 file: / javascript: / data: 这类会把本地文件或脚本塞进 webview 的方案。 */
function capSafeUrl(url) {
  const s = String(url || '').trim();
  if (!s) return capHome();
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(s) ? s : 'http://' + s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch (e) {
    return null;
  }
}

async function capOpenInternal(url, useProbe) {
  const safe = capSafeUrl(url);
  if (!safe) return { ok: false, error: '只支持 http/https 地址' };
  url = safe;
  capProbeOn = useProbe !== false;
  if (capWin && !capWin.isDestroyed()) { try { capWin.destroy(); } catch (e) {} capWin = null; }
  capWin = new BrowserWindow({
    width: 1280, height: 860, title: '抓包浏览器',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#dee1e6', symbolColor: '#3c4043', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, 'cap', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  });
  capWin.setMenuBarVisibility(false);
  capHookDownloads();
  capPendingInit = { url, probe: capProbeOn };
  capWin.loadFile(path.join(__dirname, 'cap', 'shell.html'));
  capWin.on('closed', () => { capWin = null; capSend({ kind: 'closed' }); });
  return { ok: true, probe: capProbeOn, shell: true };
}

ipcMain.handle('capOpen', async (event, opts) => {
  const o = opts || {};
  return capOpenInternal(o.url, o.probe);
});

ipcMain.handle('capNavigate', async (event, opts) => {
  const url = String((opts || {}).url || '').trim();
  if (!capWin || capWin.isDestroyed()) return capOpenInternal(url, capProbeOn);
  const safe = capSafeUrl(url);
  if (!safe) return { ok: false, error: '只支持 http/https 地址' };
  capCmd('navigate', { url: safe });
  return { ok: true };
});

ipcMain.handle('capBack', async () => { capCmd('back'); return { ok: true }; });
ipcMain.handle('capForward', async () => { capCmd('forward'); return { ok: true }; });
ipcMain.handle('capReload', async () => { capCmd('reload'); return { ok: true }; });

ipcMain.handle('capClose', async () => {
  if (capWin && !capWin.isDestroyed()) { try { capWin.destroy(); } catch (e) {} }
  capWin = null;
  return { ok: true };
});

ipcMain.handle('capExportHar', async (event, har) => {
  const r = await dialog.showSaveDialog(win, {
    title: '导出 HAR',
    defaultPath: path.join(app.getPath('documents'), 'capture-' + Date.now() + '.har'),
    filters: [{ name: 'HAR', extensions: ['har', 'json'] }]
  });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  try { fs.writeFileSync(r.filePath, typeof har === 'string' ? har : JSON.stringify(har, null, 2), 'utf8'); }
  catch (e) { return { ok: false, msg: e.message }; }
  return { ok: true, file: r.filePath };
});

ipcMain.handle('printerStatus', async () => runPSJson('printer.ps1', ['-Mode', 'status'], false));

ipcMain.handle('printerAction', async (event, req) => {
  const rf = writeReq(req || {});
  const action = String((req || {}).action || '');
  const needsAdmin = ['clear', 'clear-all', 'restart-spooler'].includes(action);
  const r = await runPSJson('printer.ps1', ['-Mode', 'action', '-Json', rf], needsAdmin);
  try { fs.unlinkSync(rf); } catch (e) {}
  auditSys('printer', action + ' ' + String((req || {}).name || ''), { ok: !!(r && r.ok), error: (r && r.msg) || (r && r.error) || '' });
  return r;
});


/* ---------------- 快速访问 / 电源：Node 直读 + 缓存（避免 PowerShell 冷启动） ---------------- */
function qaDir() { return path.join(app.getPath('appData'), 'safe-center', 'quickaccess'); }
function qaSrcFile() { return path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Recent', 'AutomaticDestinations', 'f01b4d95cf55d32a.automaticDestinations-ms'); }
function qaCfg() { return path.join(qaDir(), 'config.json'); }
function fmtTime(d) { return d.toISOString().replace('T', ' ').slice(0, 19); }

function qaStatusFast() {
  const dir = qaDir();
  let mirror = 'D:\\Backup\\QuickAccess';
  try {
    const c = JSON.parse(fs.readFileSync(qaCfg(), 'utf8').replace(/^\uFEFF/, ''));
    if (c && c.mirror) mirror = String(c.mirror);
  } catch (e) {}
  let backups = [];
  try {
    backups = fs.readdirSync(dir)
      .filter(f => f.endsWith('.automaticDestinations-ms'))
      .map(f => { const st = fs.statSync(path.join(dir, f)); return { name: f, size: st.size, time: fmtTime(st.mtime) }; })
      .sort((a, b) => b.time.localeCompare(a.time));
  } catch (e) {}
  let exists = false, size = 0, mtime = '';
  try { const st = fs.statSync(qaSrcFile()); exists = true; size = st.size; mtime = fmtTime(st.mtime); } catch (e) {}
  const auto = fs.existsSync(path.join(dir, 'autotask.on'));
  return { ok: true, exists, path: qaSrcFile(), size, mtime, backups, backupCount: backups.length, autoTask: auto, mirrorDir: mirror, explorerCrashes: 0 };
}

const powerCache = { data: null, ts: 0, refreshing: false };
function decodeConsole(buf) {
  try {
    if (typeof buf === 'string') return buf;
    return new TextDecoder('gbk').decode(buf);
  } catch (e) {
    try { return Buffer.from(buf).toString('utf8'); } catch (e2) { return ''; }
  }
}
function runCmd(file, args) {
  return new Promise((resolve) => {
    // Windows 中文控制台输出为 GBK，必须按 buffer 接收后显式解码，否则中文变乱码
    execFile(file, args, { windowsHide: true, timeout: 20000, encoding: 'buffer' }, (err, stdout) => {
      resolve(decodeConsole(stdout || Buffer.alloc(0)));
    });
  });
}
function parseRequests(txt) {
  const items = [];
  let section = '';
  let last = null;
  for (const raw of String(txt).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sec = line.match(/^(DISPLAY|SYSTEM|AWAYMODE|执行|PERFBOOST|ACTIVELOCKSCREEN):$/);
    if (sec) { section = sec[1]; last = null; continue; }
    if (line === '无。' || line === 'None.') continue;
    const proc = line.match(/^\[PROCESS\]\s*(.+)$/);
    const drv = line.match(/^\[DRIVER\]\s*(.+)$/);
    if (proc) { last = { kind: section, type: '进程', name: path.basename(proc[1]), path: proc[1], reason: '', pid: 0 }; items.push(last); continue; }
    if (drv) { last = { kind: section, type: '驱动', name: drv[1], path: '', reason: '', pid: 0 }; items.push(last); continue; }
    if (last && !last.reason) last.reason = line;
  }
  return items;
}
async function refreshPower() {
  if (powerCache.refreshing) return;
  powerCache.refreshing = true;
  try {
    const [req, vid, slp, reg] = await Promise.all([
      runCmd('powercfg', ['/requests']),
      runCmd('powercfg', ['/q', 'SCHEME_CURRENT', 'SUB_VIDEO', 'VIDEOIDLE']),
      runCmd('powercfg', ['/q', 'SCHEME_CURRENT', 'SUB_SLEEP', 'STANDBYIDLE']),
      runCmd('reg', ['query', 'HKCU\\Control Panel\\Desktop'])
    ]);
    const items = parseRequests(req);
    const pickAc = (s) => {
      const m = String(s).match(/当前交流电源设置索引:\s*0x([0-9A-Fa-f]+)/);
      return m ? parseInt(m[1], 16) : -1;
    };
    const ssActive = /ScreenSaveActive\s+REG_SZ\s+(\d+)/.exec(reg);
    const ssTime = /ScreenSaveTimeOut\s+REG_SZ\s+(\d+)/.exec(reg);
    powerCache.data = {
      ok: true,
      items, total: items.length,
      displayBlockers: items.filter(x => x.kind === 'DISPLAY').length,
      systemBlockers: items.filter(x => x.kind === 'SYSTEM').length,
      monitorTimeout: pickAc(vid),
      sleepTimeout: pickAc(slp),
      screenSaverActive: ssActive ? parseInt(ssActive[1], 10) : 0,
      screenSaverTimeout: ssTime ? parseInt(ssTime[1], 10) : 0,
      wakeTimers: 0
    };
    powerCache.ts = Date.now();
  } finally {
    powerCache.refreshing = false;
  }
}


/* ---------------- 在线更新（GitHub Release） ---------------- */
const https = require('https');
const updater = require('./updater');
const diagnostics = require('./diagnostics');
const compliance = require('./compliance');
const recovery = require('./recovery');
const cleaner = require('./cleaner');
const taskCenter = require('./task-center');
const taskStore = require('./tasks');
const bigfileRules = require('./bigfile-rules');
const cleanHints = require('./clean-item-hints');

/* ---------------- 任务中心打点（A4） ---------------- */
// 长任务统一在此登记：进入前 create、进度 update、结束 finish/fail、取消 cancel + 杀子进程。
// 说明：
//   - 运行时句柄（child.kill）存放在 taskRuntime，任务结束后立即释放；
//   - 同一个任务重复结束不会改写状态（tasks.js 内部保证）；
//   - 终态任务只保留最近 FINISHED_TASK_LIMIT 条，避免任务面板无限增长。
const FINISHED_TASK_LIMIT = 20;
const taskRuntime = new Map();

/** 新建任务并返回 id；失败（脏参数）时返回 null，调用方按“无任务”继续。 */
function taskStart(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const type = typeof m.type === 'string' && m.type.trim() ? m.type.trim() : 'task';
  const label = typeof m.label === 'string' && m.label.trim() ? m.label.trim() : type;
  let snap;
  try { snap = taskStore.create(type, label); } catch (e) { return null; }
  taskRuntime.set(snap.id, { kill: null, cancelled: false });
  return snap.id;
}

/**
 * 绑定取消动作（杀子进程）；kill 传 null 表示“此阶段不可取消”。
 * 只有真正拿到子进程句柄的任务才会在界面上显示“取消”按钮。
 */
function taskAttach(id, kill) {
  if (!id) return;
  const entry = taskRuntime.get(id);
  if (!entry) return;
  entry.kill = typeof kill === 'function' ? kill : null;
  try { taskStore.setCancellable(id, !!entry.kill); } catch (e) {}
}

function taskUpdate(id, patch) {
  if (!id) return;
  try { taskStore.update(id, patch); } catch (e) {}
}

/**
 * 结束任务：ok 为真走 finish，否则 fail；已取消的任务只做清理。
 * 结算时清掉“正在执行/等待授权”这类过程文案，避免失败原因或完成态被旧文案遮住。
 */
function taskSettle(id, options) {
  if (!id) return;
  const entry = taskRuntime.get(id);
  const cancelled = !!(entry && entry.cancelled) || taskStore.isCancelled(id);
  const opts = options && typeof options === 'object' ? options : {};
  try {
    if (!cancelled) {
      taskStore.update(id, { message: opts.message || '' });
      if (opts.ok) taskStore.finish(id, { ok: true, result: opts.result === undefined ? null : opts.result });
      else taskStore.fail(id, opts.error || '任务执行失败');
    }
  } catch (e) {}
  taskRuntime.delete(id);
  try { taskStore.prune(FINISHED_TASK_LIMIT); } catch (e) {}
}

/** 是否已被用户取消（同时反映到 callStreaming 的返回值上）。 */
function taskAborted(id) {
  if (!id) return false;
  const entry = taskRuntime.get(id);
  return !!(entry && entry.cancelled) || taskStore.isCancelled(id);
}

/** 把后端的 PROGRESS 行换成任务进度：total 已知才算百分比，否则只更新文字。 */
function taskProgress(id, p) {
  if (!id || !p) return;
  const done = Number(p.done);
  const total = Number(p.total);
  const patch = {};
  if (Number.isFinite(total) && total > 0 && Number.isFinite(done)) {
    patch.progress = Math.max(0, Math.min(100, (done / total) * 100));
  }
  if (p.label) patch.message = String(p.label).slice(0, 160);
  if (Object.keys(patch).length) taskUpdate(id, patch);
}

/** 任务结果只留摘要，避免把整份扫描结果塞进内存态任务表。 */
function taskSummaryOf(res) {
  if (!res || typeof res !== 'object') return null;
  const out = {};
  if (Array.isArray(res.items)) out.items = res.items.length;
  if (typeof res.scanned === 'number') out.scanned = res.scanned;
  if (typeof res.freedBytes === 'number') out.freedBytes = res.freedBytes;
  if (typeof res.aborted === 'boolean') out.aborted = res.aborted;
  if (typeof res.count === 'number') out.count = res.count;
  return Object.keys(out).length ? out : null;
}

/* ---------------- 任务中心推送（R-11） ----------------
 * tasks.js 每次 create/update/结束/取消/裁剪/清空都会回调一次；这里原样转发给
 * 所有窗口（没有窗口就跳过）。payload = { id, patch }，patch 只带本次变化的
 * 字段，字段名与 tasksList 的 vm.rows 保持一致（state/progress/message/error/
 * finishedAt/cancellable），删除事件额外带 patch.removed = true。
 * 渲染层仍保留 5 秒兜底轮询，所以这里不需要心跳；漏推只影响实时性。
 */
function broadcastTaskUpdate(change) {
  const payload = change && typeof change === 'object'
    ? { id: String(change.id || ''), patch: change.patch && typeof change.patch === 'object' ? change.patch : {} }
    : { id: '', patch: {} };
  for (const target of BrowserWindow.getAllWindows()) {
    if (!target || target.isDestroyed()) continue;
    try {
      target.webContents.send('task-updated', payload);
    } catch (e) {
      logLine('WARN', 'task-updated send: ' + e.message);
    }
  }
}

// 只注册一次；app ready 之前不注册，避免把启动期任务推给尚不存在的窗口。
let taskPushOff = null;
function registerTaskPush() {
  if (taskPushOff) return;
  taskPushOff = taskStore.onChange(broadcastTaskUpdate);
}

// 通用审计与 userMessage 兜底已在本文件顶部统一安装（见 AUDITED_CHANNELS / ipcMain.handle 包装），
// 这里只保留更新相关状态。
const UPDATE_REPO = 'zhouyancheng2010/NetRepair';
let updateCache = { latest: '', url: '', size: 0, notes: '', at: 0 };
let updateDownloaded = '';
let updateVerified = false;

// 升级包签名校验：策略来自 app/signing.json（自签名证书指纹 + 是否强制）
const updateSig = require('./update-signature');
const signingPolicy = updateSig.loadPolicy(__dirname);
const verifyAuthenticode = updateSig.verifyAuthenticode;

function cmpVersion(a, b) {
  const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

function httpsJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'NetRepair-Updater', Accept: 'application/vnd.github+json' } }, (res) => {
      if (res.statusCode >= 300 && res.headers.location) {
        res.resume();
        return httpsJson(res.headers.location).then(resolve, reject);
      }
      let buf = '';
      res.on('data', (d) => { buf += d; });
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('返回不是 JSON')); } });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('请求超时')));
  });
}

function httpsText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'NetRepair-Updater' } }, (res) => {
      if (res.statusCode >= 300 && res.headers.location) {
        res.resume();
        return httpsText(res.headers.location).then(resolve, reject);
      }
      let buf = '';
      res.on('data', (d) => { buf += d; });
      res.on('end', () => resolve(buf));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('请求超时')));
  });
}

function downloadFile(url, dest, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'NetRepair-Updater' } }, (res) => {
      if (res.statusCode >= 300 && res.headers.location && redirects < 5) {
        res.resume();
        return downloadFile(res.headers.location, dest, onProgress, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const total = Number(res.headers['content-length'] || 0);
      let got = 0;
      const ws = fs.createWriteStream(dest);
      res.on('data', (c) => { got += c.length; if (onProgress) onProgress(got, total); });
      res.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', () => resolve({ size: got, total }));
      res.pipe(ws);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('下载超时')));
  });
}

async function autoCheckUpdate() {
  try {
    if (!app.isPackaged) return;
    const s = readSettings();
    if (s.updateAutoCheck === false) return;
    const rel = await httpsJson('https://api.github.com/repos/' + UPDATE_REPO + '/releases/latest');
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    const asset = (rel.assets || []).find(a => /Setup\.exe$/i.test(a.name || ''));
    updateCache = { latest, url: asset ? asset.browser_download_url : '', size: asset ? asset.size : 0, notes: rel.body || '', shaUrl: updater.pickShaAsset(rel.assets || [], latest), at: Date.now() };
    const current = app.getVersion();
    if (cmpVersion(latest, current) > 0) {
      logLine('INFO', 'update available: ' + current + ' -> ' + latest);
      try { if (win && !win.isDestroyed()) win.webContents.send('update-available', { current, latest, url: updateCache.url }); } catch (e) {}
    }
  } catch (e) {
    logLine('ERROR', 'autoCheckUpdate: ' + e.message);
  }
}

ipcMain.handle('updateCheck', async () => {
  try {
    const rel = await httpsJson('https://api.github.com/repos/' + UPDATE_REPO + '/releases/latest');
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    const asset = (rel.assets || []).find(a => /Setup\.exe$/i.test(a.name || ''));
    updateCache = { latest, url: asset ? asset.browser_download_url : '', size: asset ? asset.size : 0, notes: rel.body || '', shaUrl: updater.pickShaAsset(rel.assets || [], latest), at: Date.now() };
    const current = app.getVersion();
    return { ok: true, current, latest, hasUpdate: cmpVersion(latest, current) > 0, url: updateCache.url, size: updateCache.size, notes: updateCache.notes };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('updateDownload', async (event) => {
  try {
    if (!updateCache.url) return { ok: false, error: '还没有检查到可下载的版本' };
    // fail-closed：没有 SHA256 校验文件就不下载、不安装（旧实现会 verified=false 继续安装）
    if (!updateCache.shaUrl) return { ok: false, error: '该版本没有提供 SHA256 校验文件，已拒绝自动更新' };
    const dir = path.join(app.getPath('temp'), 'SafeCenter-Update');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, 'SafeCenter-' + updateCache.latest + '-Setup.exe');
    const wc = event.sender;
    await downloadFile(updateCache.url, dest, (got, total) => {
      try { wc.send('update-progress', { got, total, pct: total ? Math.round(got * 100 / total) : 0 }); } catch (e) {}
    });
    let verified = false;
    const txt = await httpsText(updateCache.shaUrl);
    const expected = updater.parseShaFile(txt);
    if (!expected) { try { fs.unlinkSync(dest); } catch (e) {} return { ok: false, error: '校验文件格式不正确，已取消安装' }; }
    const v = await updater.verifyFile(dest, expected);
    if (!v.ok) { try { fs.unlinkSync(dest); } catch (e) {} return { ok: false, error: '安装包校验失败（SHA256 不匹配），已删除下载文件' }; }
    verified = true;

    // Authenticode 校验：签名有效且指纹匹配才叫"可信发布者"。
    // 自签名证书在没导入信任的机器上签名状态不是 Valid，所以默认不强制（require=false），
    // 只在审计里记一条；换成 CA 证书后把 app/signing.json 的 require 改成 true 即 fail-closed。
    let signStatus = 'NOSIG';
    let signThumb = '';
    try {
      const sig = await verifyAuthenticode(dest);
      signStatus = sig.status;
      signThumb = sig.thumbprint;
      if (!updateSig.signatureTrusted(sig, signingPolicy)) {
        logLine('WARN', `update signature: status=${sig.status} thumb=${sig.thumbprint || '-'} pinned=${signingPolicy.thumbprint || '-'}`);
        audit.log({ action: 'update-signature-warn', target: dest, result: 'warn', detail: `status=${sig.status}`, user: currentUser() });
        if (signingPolicy.require) {
          try { fs.unlinkSync(dest); } catch (e) {}
          updateVerified = false;
          return { ok: false, error: '安装包签名校验未通过，已拒绝自动更新' };
        }
      } else {
        logLine('INFO', 'update signature ok: ' + sig.thumbprint);
      }
    } catch (e) {
      logLine('WARN', 'update signature check failed: ' + e.message);
      if (signingPolicy.require) {
        try { fs.unlinkSync(dest); } catch (e2) {}
        updateVerified = false;
        return { ok: false, error: '无法校验安装包签名，已拒绝自动更新' };
      }
    }

    updateDownloaded = dest;
    updateVerified = true;
    return { ok: true, path: dest, size: fs.statSync(dest).size, verified, signature: { status: signStatus, thumbprint: signThumb } };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('dockerReclaim', async (event, opts) => {
  const args = [];
  if (opts && opts.apply) args.push('-Apply');
  if (opts && opts.pruneAll) args.push('-PruneAll');
  return runPSJson('docker-reclaim.ps1', args, true, { type: 'docker', label: opts && opts.apply ? 'Docker 磁盘回收（执行）' : 'Docker 磁盘回收（预演）' });
});

ipcMain.handle('tasksList', async () => {
  try {
    const tasks = taskStore.list();
    return { ok: true, vm: taskCenter.buildViewModel(tasks), summary: taskCenter.summarize(tasks) };
  } catch (e) { return { ok: false, error: e.message }; }
});

// 取消运行中的任务：先确认“真的有子进程可杀”，再标记取消并杀进程。
// 提权阶段（UAC 拉起的进程不在本进程树里）与直连式短任务没有句柄，直接拒绝，
// 避免界面显示“已取消”而后台还在改系统。
ipcMain.handle('taskCancel', async (event, id) => {
  const key = String(id || '');
  if (!key) return { ok: false, error: '缺少任务 ID' };
  const running = taskStore.list().some((t) => t.id === key && t.state === 'running');
  if (!running) return { ok: false, error: '任务不在运行中' };
  const entry = taskRuntime.get(key);
  if (!entry || typeof entry.kill !== 'function') {
    return { ok: false, error: '该任务当前阶段不支持取消（提权执行中或不可中断）' };
  }
  entry.cancelled = true;
  const ok = taskStore.cancel(key);
  try { entry.kill(); } catch (e) { logLine('WARN', 'taskCancel kill: ' + e.message); }
  logLine('INFO', 'taskCancel ' + key + ' -> ' + ok);
  return { ok, error: ok ? '' : '任务不在运行中' };
});

// 清空终态任务（已完成 / 失败 / 已取消）
ipcMain.handle('tasksClear', async () => {
  try {
    const removed = taskStore.clearFinished();
    return { ok: true, removed };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('deepCleanScan', async () => {
  try { return { ok: true, items: cleaner.scan() }; } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('deepCleanRun', async (event, keys) => {
  try { return cleaner.clean(keys || []); } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('recoveryList', async () => {
  try { return { ok: true, items: await recovery.list({ limit: 200 }) }; } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('recoveryRestore', async (event, id) => {
  try { return await recovery.restore(String(id || '')); } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('recoveryPurge', async (event, opts) => {
  try { return await recovery.purge(opts || {}); } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('diagExport', async () => {
  try {
    const dir = path.join(app.getPath('temp'), 'SafeCenter-Diag-' + Date.now());
    fs.mkdirSync(dir, { recursive: true });
    await diagnostics.writeSnapshot(path.join(dir, 'info.json'));
    const copies = [
      [path.join(app.getPath('appData'), 'safe-center', 'settings.json'), path.join(dir, 'settings.json')],
      [path.join(app.getPath('appData'), 'safe-center', 'logs'), path.join(dir, 'logs')],
      [path.join(app.getPath('appData'), 'safe-center', 'audit'), path.join(dir, 'audit')]
    ];
    for (const [src, dst] of copies) {
      try {
        if (!fs.existsSync(src)) continue;
        if (fs.statSync(src).isDirectory()) fs.cpSync(src, dst, { recursive: true });
        else fs.copyFileSync(src, dst);
      } catch (e) {}
    }
    const zip = path.join(app.getPath('desktop'), 'SafeCenter-Diag-' + Date.now() + '.zip');
    const r = await new Promise((resolve) => {
      const { execFile } = require('child_process');
      execFile('powershell.exe', ['-NoProfile', '-Command', 'Compress-Archive -Path "' + dir + '\*" -DestinationPath "' + zip + '" -Force'], { windowsHide: true }, (err) => resolve(!err));
    });
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    return { ok: r, file: zip };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('updateFromFile', async () => {
  try {
    const r = await dialog.showOpenDialog(win, {
      title: '选择升级安装包（exe/msi）',
      properties: ['openFile'],
      filters: [{ name: '安装包', extensions: ['exe', 'msi'] }]
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
    const file = r.filePaths[0];
    // fail-closed：手动升级也必须提供同名 .sha256，否则不予执行（旧实现没有就直装）
    const sha = file + '.sha256';
    if (!fs.existsSync(sha)) return { ok: false, error: '同目录缺少 .sha256 校验文件，已拒绝安装' };
    const expected = updater.parseShaFile(fs.readFileSync(sha, 'utf8'));
    if (!expected) return { ok: false, error: '.sha256 内容格式不正确，已拒绝安装' };
    const v = await updater.verifyFile(file, expected);
    if (!v.ok) return { ok: false, error: '安装包校验失败（与 .sha256 不匹配）' };
    const isMsi = /\.msi$/i.test(file);
    const child = require('child_process').spawn(
      isMsi ? 'msiexec.exe' : file,
      isMsi ? ['/i', file, '/qn'] : ['/S'],
      { detached: true, stdio: 'ignore' }
    );
    child.unref();
    setTimeout(() => { try { isQuitting = true; app.quit(); } catch (e) {} }, 1500);
    return { ok: true, file, verified: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('settingsExport', async () => {
  const r = await dialog.showSaveDialog(win, {
    title: '导出设置',
    defaultPath: path.join(app.getPath('documents'), 'SafeCenter-Settings-' + Date.now() + '.json'),
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  try {
    const data = { app: 'SafeCenter', version: app.getVersion(), exportedAt: new Date().toISOString(), settings: readSettings() };
    fs.writeFileSync(r.filePath, JSON.stringify(data, null, 2), 'utf8');
    return { ok: true, file: r.filePath };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('settingsImport', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '导入设置',
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
  try {
    const raw = fs.readFileSync(r.filePaths[0], 'utf8').replace(/^\uFEFF/, '');
    const obj = JSON.parse(raw);
    const s = obj && obj.settings ? obj.settings : obj;
    if (!s || typeof s !== 'object') return { ok: false, error: '文件内容不是设置对象' };
    const allowed = Object.keys(readSettings());
    const patch = {};
    let n = 0;
    for (const k of Object.keys(s)) {
      if (!allowed.includes(k)) continue;
      patch[k] = s[k];
      n++;
    }
    if (!n) return { ok: false, error: '没有可导入的设置项' };
    writeSettings(patch);
    return { ok: true, count: n, file: r.filePaths[0] };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('auditExport', async () => {
  const r = await dialog.showSaveDialog(win, {
    title: '导出审计日志',
    defaultPath: path.join(app.getPath('documents'), 'SafeCenter-Audit-' + Date.now() + '.json'),
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  return audit.exportTo(r.filePath);
});

// 审计查询：直接把 audit.query 的结果（数组）返回给渲染层；
// 查询失败时 audit.query 内部已兜底成空数组，不会把异常抛到主进程。
ipcMain.handle('auditQuery', async (event, opts) => audit.query(opts || {}));

// 审计链校验：audit.js 的 verify() 由另一个改动引入，可能尚未就绪。
// 缺失时返回 { ok:false, reason:'unavailable' }，绝不让 IPC 通道崩掉主进程。
ipcMain.handle('auditVerify', async () => {
  try {
    return typeof audit.verify === 'function' ? await audit.verify() : { ok: false, reason: 'unavailable' };
  } catch (e) {
    return { ok: false, reason: 'error', error: e && e.message ? e.message : String(e) };
  }
});

ipcMain.handle('consentStatus', async () => {
  const rec = compliance.getConsent();
  return { ok: true, accepted: !!rec.accepted, record: rec, text: compliance.consentText() };
});

ipcMain.handle('consentAccept', async () => {
  const rec = compliance.acceptConsent({ version: app.getVersion() });
  return rec;
});

ipcMain.handle('updateInstall', async () => {
  try {
    if (!updateDownloaded || !fs.existsSync(updateDownloaded)) return { ok: false, error: '安装包尚未下载' };
    // 只有通过 SHA256 校验的包才允许执行（配合 updateDownload 的 fail-closed）
    if (!updateVerified) return { ok: false, error: '安装包未通过校验，已拒绝安装' };
    const { spawn } = require('child_process');
    const child = spawn(updateDownloaded, ['/S'], { detached: true, stdio: 'ignore' });
    child.unref();
    setTimeout(() => { try { isQuitting = true; app.quit(); } catch (e) {} }, 1500);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('qaStatus', async () => qaStatusFast());

ipcMain.handle('powerStatus', async () => {
  if (!powerCache.data) {
    refreshPower();
    return { ok: true, refreshing: true, items: [], total: 0, monitorTimeout: -1, sleepTimeout: -1, screenSaverActive: 0, screenSaverTimeout: 0, displayBlockers: 0, systemBlockers: 0 };
  }
  if (Date.now() - powerCache.ts > 30000) refreshPower();
  return Object.assign({}, powerCache.data, { refreshing: powerCache.refreshing });
});

ipcMain.handle('qaBackup', async () => runPSJson('quickaccess.ps1', ['-Mode', 'backup'], false, { type: 'qa-backup', label: '快速访问备份' }));
ipcMain.handle('qaImportRestore', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择快速访问备份文件',
    properties: ['openFile'],
    filters: [
      { name: '快速访问备份', extensions: ['automaticDestinations-ms', 'ms'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
  const file = r.filePaths[0];
  const res = await runPSJson('quickaccess.ps1', ['-Mode', 'restorefile', '-File', file], false, { type: 'qa-restore', label: '快速访问还原' });
  return Object.assign({ file }, res || {});
});

ipcMain.handle('qaOpenDir', async () => {
  let dir = 'D:\\Backup\\QuickAccess';
  try {
    const cfg = path.join(app.getPath('appData'), 'safe-center', 'quickaccess', 'config.json');
    if (fs.existsSync(cfg)) {
      const c = JSON.parse(fs.readFileSync(cfg, 'utf8').replace(/^\uFEFF/, ''));
      if (c && c.mirror) dir = String(c.mirror);
    }
  } catch (e) {}
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) return { ok: false, error: err, dir };
    return { ok: true, dir };
  } catch (e) { return { ok: false, error: e.message, dir }; }
});

ipcMain.handle('qaSetMirror', async (event, req) => {
  const path = String((req || {}).path || '').trim();
  if (!path) return { ok: false, error: '路径不能为空' };
  return runPSJson('quickaccess.ps1', ['-Mode', 'setmirror', '-Mirror', path], false);
});

ipcMain.handle('qaAutoTask', async (event, req) => {
  const enable = !!(req || {}).enable;
  const args = enable ? ['-Mode', 'autotask', '-Enable', '-AppPath', process.execPath] : ['-Mode', 'autotask'];
  const res = await runPSJson('quickaccess.ps1', args, false);
  try {
    const flag = path.join(qaDir(), 'autotask.on');
    if (res && res.ok) {
      if (enable) fs.writeFileSync(flag, new Date().toISOString(), 'utf8');
      else { try { fs.unlinkSync(flag); } catch (e) {} }
    }
  } catch (e) {}
  return res;
});
ipcMain.handle('qaRestore', async (event, req) => runPSJson('quickaccess.ps1', ['-Mode', 'restore', '-Name', String((req || {}).name || '')], false));

ipcMain.handle('powerApply', async () => runPSJson('power.ps1', ['-Mode', 'apply'], false));
ipcMain.handle('powerKill', async (event, req) => runPSJson('power.ps1', ['-Mode', 'kill', '-ProcId', String((req || {}).pid || 0)], false));

ipcMain.handle('ctxBatch', async (event, req) => {
  const o = req || {};
  const paths = (o.paths || []).filter(Boolean);
  if (!paths.length) return { ok: false, error: '没有要处理的项' };
  return runPSJson('ctxmenu.ps1', ['-Mode', 'batch', '-Action', String(o.action || 'disable'), '-Paths', paths.join('|')], false);
});

ipcMain.handle('ctxScan', async () => runPSJson('ctxmenu.ps1', ['-Mode', 'scan'], false));

ipcMain.handle('ctxDisable', async (event, req) => {
  const path = String((req || {}).path || '');
  if (!path) return { ok: false, error: '缺少路径' };
  const parts = path.split('\\');
  const root = parts[0];
  const name = parts[parts.length - 1];
  const base = parts.slice(3, -1).join('\\');
  return runPSJson('ctxmenu.ps1', ['-Mode', 'disable', '-Root', root, '-Base', base, '-Name', name], false);
});

ipcMain.handle('ctxEnable', async (event, req) => {
  const path = String((req || {}).path || '');
  if (!path) return { ok: false, error: '缺少路径' };
  return runPSJson('ctxmenu.ps1', ['-Mode', 'enable', '-Root', path], false);
});

ipcMain.handle('ctxRestoreAll', async () => runPSJson('ctxmenu.ps1', ['-Mode', 'restore'], false));

ipcMain.handle('ctxLock', async (event, req) => {
  const clsid = String((req || {}).clsid || '').trim();
  const label = String((req || {}).name || clsid);
  if (!clsid) return { ok: false, error: '缺少 CLSID' };
  return runPSJson('ctxmenu.ps1', ['-Mode', 'lock', '-Clsid', clsid, '-Label', label], true);
});

ipcMain.handle('ctxUnlock', async (event, req) => {
  const clsid = String((req || {}).clsid || '').trim();
  if (!clsid) return { ok: false, error: '缺少 CLSID' };
  return runPSJson('ctxmenu.ps1', ['-Mode', 'unlock', '-Clsid', clsid], true);
});

ipcMain.handle('ctxEnableKey', async (event, req) => {
  const o = req || {};
  const parts = String(o.path || '').split('\\');
  const root = parts[0];
  const name = parts[parts.length - 1];
  const base = parts.slice(3, -1).join('\\');
  if (!root || !base || !name) return { ok: false, error: '路径不完整' };
  return runPSJson('ctxmenu.ps1', ['-Mode', 'enablekey', '-Root', root, '-Base', base, '-Name', name], false);
});

ipcMain.handle('ctxRecheck', async () => runPSJson('ctxmenu.ps1', ['-Mode', 'recheck'], false));

ipcMain.handle('ctxLockKey', async (event, req) => {
  const o = req || {};
  const parts = String(o.path || '').split('\\');
  const root = parts[0];
  const name = parts[parts.length - 1];
  const base = parts.slice(3, -1).join('\\');
  if (!root || !base || !name) return { ok: false, error: '路径不完整' };
  return runPSJson('ctxmenu.ps1', ['-Mode', 'lockkey', '-Root', root, '-Base', base, '-Name', name,
    '-Label', String(o.label || name), '-Clsid', String(o.clsid || '')], !!o.clsid);
});

ipcMain.handle('ctxUnlockKey', async (event, req) => {
  const o = req || {};
  const parts = String(o.path || '').split('\\');
  const root = parts[0];
  const name = parts[parts.length - 1];
  const base = parts.slice(3, -1).join('\\');
  if (!root || !base || !name) return { ok: false, error: '路径不完整' };
  return runPSJson('ctxmenu.ps1', ['-Mode', 'unlockkey', '-Root', root, '-Base', base, '-Name', name,
    '-Clsid', String(o.clsid || '')], !!o.clsid);
});

ipcMain.handle('startupStatus', async () => runPSJson('startup.ps1', ['-Mode', 'status'], false));

ipcMain.handle('startupAction', async (event, req) => {
  const rf = writeReq(req || {});
  const id = String((req || {}).id || '');
  // 只有 HKLM 与计划任务需要管理员；HKCU/启动文件夹普通权限即可，避免每次都弹 UAC
  const needsAdmin = id.startsWith('HKLM|') || id.startsWith('task|');
  const r = await runPSJson('startup.ps1', ['-Mode', 'action', '-Json', rf], needsAdmin);
  try { fs.unlinkSync(rf); } catch (e) {}
  auditSys('startup', String((req || {}).action || '') + ' ' + String((req || {}).id || ''), { ok: !!(r && r.ok), error: (r && r.msg) || (r && r.error) || '' });
  return r;
});

ipcMain.handle('snapshotExport', async (event, opts) => {
  const o = opts || {};
  const secs = Array.isArray(o.sections) && o.sections.length ? o.sections.join(',') : 'tasks,drives,printers,firewall,hosts,power,shell,software,network';
  const r = await dialog.showSaveDialog(win, {
    title: '导出整机配置快照',
    defaultPath: path.join(app.getPath('documents'), `整机配置快照-${new Date().toISOString().slice(0, 10)}.json`),
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  const code = await runPSWithTask('snapshot.ps1', ['-Mode', 'export', '-Sections', secs], false, r.filePath, { type: 'snapshot-export', label: '导出整机配置快照' });
  if (code !== 0) return { ok: false, msg: '导出失败（退出码 ' + code + '）' };
  let counts = {};
  try {
    const d = JSON.parse(fs.readFileSync(r.filePath, 'utf8').replace(/^\uFEFF/, ''));
    for (const k of Object.keys(d.sections || {})) {
      const v = d.sections[k];
      counts[k] = Array.isArray(v) ? v.length : 1;
    }
  } catch (e) {}
  auditSys('snapshot-export', path.basename(r.filePath), { ok: true, name: secs });
  return { ok: true, file: r.filePath, counts };
});

ipcMain.handle('snapshotImport', async (event, opts) => {
  const o = opts || {};
  const secs = Array.isArray(o.sections) && o.sections.length ? o.sections.join(',') : 'tasks,drives,printers,firewall,hosts,power,shell';
  const r = await dialog.showOpenDialog(win, {
    title: '选择整机配置快照',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
  const file = r.filePaths[0];
  const args = ['-Mode', 'import', '-In', file, '-Sections', secs];
  if (o.dryRun) args.push('-DryRun');
  const res = await runPSJson('snapshot.ps1', args, !o.dryRun, { type: 'snapshot-import', label: o.dryRun ? '整机快照预演导入' : '导入整机配置快照' });
  auditSys('snapshot-import', path.basename(file), { ok: !!(res && res.ok), name: o.dryRun ? 'dry-run' : secs });
  return Object.assign({ file, sections: secs }, res || {});
});

ipcMain.handle('smbTest', async (event, req) => {
  const rf = writeReq(req || {});
  const r = await runPSJson('smb-test.ps1', ['-Json', rf], false);
  try { fs.unlinkSync(rf); } catch (e) {}
  return r;
});

ipcMain.handle('smbExport', async (event, opts) => {
  const o = opts || {};
  const r = await dialog.showSaveDialog(win, {
    title: '导出共享与权限',
    defaultPath: path.join(app.getPath('documents'), `共享权限备份-${new Date().toISOString().slice(0, 10)}.json`),
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  const args = o.ntfs ? ['-Ntfs', '-Depth', String(Number.isInteger(o.depth) ? o.depth : 3)] : [];
  const code = await runPSWithTask('smb-export.ps1', args, false, r.filePath, { type: 'smb-export', label: '导出共享与权限' });
  if (code !== 0) return { ok: false, msg: '导出失败（退出码 ' + code + '）' };
  let summary = {};
  try {
    const d = JSON.parse(fs.readFileSync(r.filePath, 'utf8').replace(/^\uFEFF/, ''));
    summary = { shares: (d.shares || []).length, groups: (d.groups || []).length, ntfs: (d.ntfs || []).length };
  } catch (e) {}
  return { ok: true, file: r.filePath, summary };
});

ipcMain.handle('smbImport', async (event, opts) => {
  const o = opts || {};
  const r = await dialog.showOpenDialog(win, {
    title: '选择共享权限备份',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
  const file = r.filePaths[0];
  if (!o.dryRun) {
    try { await runPS('smb-export.ps1', ['-Ntfs', '-Depth', '3'], false, file + '.before.json'); } catch (e) {}
  }
  const args = ['-InFile', file, '-Mode', o.mode === 'replace' ? 'replace' : 'merge'];
  if (o.dryRun) args.push('-DryRun');
  const res = await runPSJson('smb-import.ps1', args, !o.dryRun, { type: 'smb-import', label: o.dryRun ? '共享权限预演导入' : '导入共享权限' });
  auditSys('smb-import', path.basename(file), { ok: !!(res && res.ok), name: o.dryRun ? 'dry-run' : 'apply' });
  return res;
});

/* ---------------- 用户管理 ---------------- */
ipcMain.handle('usersStatus', async () => runPSJson('users.ps1', ['-Mode', 'status'], false));

ipcMain.handle('usersAction', async (event, req) => {
  const rf = writeReq(req || {});
  const r = await runPSJson('users.ps1', ['-Mode', 'action', '-Json', rf], true);
  try { fs.unlinkSync(rf); } catch (e) {}
  auditSys('user', String((req || {}).action || '') + ' ' + String((req || {}).name || ''), { ok: !!(r && r.ok), error: (r && r.msg) || (r && r.error) || '' });
  return r;
});

ipcMain.handle('usersExport', async () => {
  const r = await dialog.showSaveDialog(win, {
    title: '导出用户与组',
    defaultPath: path.join(app.getPath('documents'), `用户与组备份-${new Date().toISOString().slice(0, 10)}.json`),
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  const code = await runPSWithTask('users.ps1', ['-Mode', 'export'], false, r.filePath, { type: 'users-export', label: '导出用户与组' });
  if (code !== 0) return { ok: false, msg: '导出失败（退出码 ' + code + '）' };
  let summary = {};
  try {
    const d = JSON.parse(fs.readFileSync(r.filePath, 'utf8').replace(/^\uFEFF/, ''));
    summary = { users: (d.users || []).length, groups: (d.groups || []).length };
  } catch (e) {}
  return { ok: true, file: r.filePath, summary, note: '密码不会导出（Windows 不提供读取），导入时需提供初始密码' };
});

ipcMain.handle('usersImportCsv', async (event, opts) => {
  const o = opts || {};
  let file = o.file;
  if (!file) {
    const r = await dialog.showOpenDialog(win, {
      title: '选择用户表格（CSV）',
      filters: [{ name: 'CSV', extensions: ['csv', 'txt'] }],
      properties: ['openFile']
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
    return { ok: true, file: r.filePaths[0], stage: 'picked' };
  }
  const rf = writeReq({
    password: String(o.password || ''),
    group: String(o.group || ''),
    dryRun: !!o.dryRun,
    bypassPolicy: !!o.bypassPolicy,
    pwdNeverExpire: o.pwdNeverExpire !== false
  });
  const res = await runPSJson('users.ps1', ['-Mode', 'import-csv', '-In', file, '-Json', rf], !o.dryRun, { type: 'users-import', label: o.dryRun ? '用户表 CSV 预演导入' : '导入用户表 CSV' });
  try { fs.unlinkSync(rf); } catch (e) {}
  auditSys('user-csv', path.basename(file), { ok: !!(res && res.ok), name: o.dryRun ? 'dry-run' : 'apply' });
  return Object.assign({ file }, res || {});
});

ipcMain.handle('usersImport', async (event, opts) => {
  const o = opts || {};
  const r = await dialog.showOpenDialog(win, {
    title: '选择用户备份',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
  const rf = writeReq({ password: String(o.password || '') });
  const res = await runPSJson('users.ps1', ['-Mode', 'import', '-In', r.filePaths[0], '-Json', rf], true, { type: 'users-import', label: '导入用户与组' });
  try { fs.unlinkSync(rf); } catch (e) {}
  auditSys('user-import', path.basename(r.filePaths[0]), { ok: !!(res && res.ok), error: (res && res.error) || '' });
  return res;
});

/* ---------------- 凭据管理 ---------------- */
ipcMain.handle('credStatus', async () => runPSJson('cred.ps1', ['-Mode', 'status'], false));

ipcMain.handle('credAction', async (event, req) => {
  const rf = writeReq(req || {});
  const r = await runPSJson('cred.ps1', ['-Mode', 'action', '-Json', rf], true);
  try { fs.unlinkSync(rf); } catch (e) {}
  auditSys('cred', String((req || {}).action || '') + ' ' + String((req || {}).target || ''), { ok: !!(r && r.ok), error: (r && r.msg) || '' });
  return r;
});

ipcMain.handle('credExport', async (event, opts) => {
  const o = opts || {};
  const r = await dialog.showSaveDialog(win, {
    title: '导出凭据',
    defaultPath: path.join(app.getPath('documents'), `凭据备份-${new Date().toISOString().slice(0, 10)}.json`),
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  const args = ['-Mode', 'export'];
  if (o.passphrase) args.push('-Passphrase', String(o.passphrase));
  const code = await runPSWithTask('cred.ps1', args, false, r.filePath, { type: 'cred-export', label: '导出凭据' });
  if (code !== 0) return { ok: false, msg: '导出失败（退出码 ' + code + '）' };
  let count = 0;
  try {
    const d = JSON.parse(fs.readFileSync(r.filePath, 'utf8').replace(/^\uFEFF/, ''));
    count = d.enc ? -1 : (d.items || []).length;
  } catch (e) {}
  return { ok: true, file: r.filePath, count, encrypted: !!o.passphrase };
});

ipcMain.handle('credImport', async (event, opts) => {
  const o = opts || {};
  const r = await dialog.showOpenDialog(win, {
    title: '选择凭据备份',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true };
  const args = ['-Mode', 'import', '-In', r.filePaths[0]];
  if (o.passphrase) args.push('-Passphrase', String(o.passphrase));
  const res = await runPSJson('cred.ps1', args, true, { type: 'cred-import', label: '导入凭据' });
  auditSys('cred-import', path.basename(r.filePaths[0]), { ok: !!(res && res.ok), error: (res && res.error) || '' });
  return res;
});

ipcMain.handle('secScan', async () => {
  return callDirect(['--secscan']);
});

ipcMain.handle('cleanScan', async (event) => {
  const res = await callStreaming(['--clean-scan'], (p) => {
    try { event.sender.send('clean-progress', p); } catch (e) {}
  }, { type: 'clean-scan', label: '垃圾扫描', timeoutMs: 300000 });
  // 给每个清理项附上「删了会怎样 + 建议」（按 id 查表，未知项按 safety 兜底）
  if (res && Array.isArray(res.items)) {
    const out = cleanHints.hintsAll(res.items);
    return Object.assign({}, res, { items: out.items, hintCounts: out.counts });
  }
  return res;
});

ipcMain.handle('clean', async (event, ids) => {
  const list = Array.isArray(ids) ? ids.join(',') : String(ids || '');
  if (!list) return { error: 'EMPTY_SELECTION' };
  const onProgress = (p) => {
    try { event.sender.send('clean-progress', p); } catch (e) {}
  };
  // 手动建任务：需要先判断“未提权 → NEED_ADMIN → 提权重跑”，不能在中途就把任务判失败
  const taskId = taskStart({ type: 'clean', label: '垃圾清理' });
  // 清理可能包含回收站 / 大目录 / DISM：默认 180s 会把大回收站直接掐断（返回 BACKEND_TIMEOUT，
  // 结果里没有 actions、freed=0，用户以为"清理过了"却什么都没删）。这里给到 30 分钟。
  let res = await callStreaming(['--clean', list], onProgress,
    Object.assign({ timeoutMs: 1800000 }, taskId ? { id: taskId } : {}));
  if (res && res.cancelled) { taskSettle(taskId, { ok: false }); return res; }
  if (res && (res.elevated === false || res.error === 'NEED_ADMIN')) {
    // 提权阶段：UAC 拉起的进程不在本进程树里，杀不掉，明确标记为不可取消
    taskAttach(taskId, null);
    taskUpdate(taskId, { message: '需要管理员权限，等待 UAC 授权…' });
    res = await callElevated(['--clean', list]);
  }
  if (taskId) {
    if (res && res.error) taskSettle(taskId, { ok: false, error: (res.detail || res.error) });
    else taskSettle(taskId, { ok: true, result: taskSummaryOf(res) });
  }
  auditClean(ids, res);
  logLine('INFO', 'clean -> freed=' + ((res && res.freedBytes) || 0));
  return res;
});

/* ---------- 设置 ---------- */
const SETTINGS_DEFAULT = { autoScan: true, showAdvanced: true, confirmClean: true, closeToTray: true, windowBounds: null };

function settingsFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function readSettings() {
  try {
    const raw = fs.readFileSync(settingsFile(), 'utf8');
    return Object.assign({}, SETTINGS_DEFAULT, JSON.parse(raw));
  } catch (e) {
    return Object.assign({}, SETTINGS_DEFAULT);
  }
}

ipcMain.handle('getSettings', async () => readSettings());

function writeSettings(partial) {
  const merged = Object.assign({}, SETTINGS_DEFAULT, readSettings(), partial || {});
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(merged, null, 2), 'utf8');
  } catch (e) {
    logLine('ERROR', 'writeSettings: ' + e.message);
  }
  return merged;
}

ipcMain.handle('setSettings', async (event, obj) => writeSettings(obj));

ipcMain.handle('getAutostartOpen', async () => {
  try { return fs.existsSync(autostartOpenMarker()); } catch (e) { return false; }
});

ipcMain.handle('setAutostartOpen', async (event, on) => {
  try {
    const f = autostartOpenMarker();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (on) fs.writeFileSync(f, new Date().toISOString(), 'utf8');
    else { try { fs.unlinkSync(f); } catch (e) {} }
    return { ok: true, enabled: !!on };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('getAutostart', async () => readAutostart());

ipcMain.handle('setAutostart', async (event, enable) => {
  writeSettings({ autoStart: !!enable });
  const ok = writeAutostart(!!enable);
  logLine('INFO', 'autostart -> ' + !!enable + ' (' + ok + ')');
  return readAutostart();
});

ipcMain.handle('buildInfo', async () => {
  try {
    const p = path.join(__dirname, 'build.json');
    const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (e) { return null; }
});

ipcMain.handle('coreVersion', async () => {
  try {
    const r = spawnSync(EXE, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const m = /"version"\s*:\s*"([^"]+)"/.exec(r.stdout || '');
    return m ? m[1] : null;
  } catch (e) {
    return null;
  }
});

ipcMain.handle('fix', async (event, id) => {
  return directWithTask(['--fix', id], { type: 'fix', label: '修复：' + String(id || ''), allowElevated: true });
});

ipcMain.handle('fixAll', async () => {
  return directWithTask(['--fix-all'], { type: 'fix', label: '一键修复', allowElevated: true });
});

ipcMain.handle('openHosts', async () => {
  shell.openPath('C:\\Windows\\System32\\drivers\\etc\\hosts');
});

ipcMain.handle('openLogs', async () => {
  try { fs.mkdirSync(logDir(), { recursive: true }); } catch (e) {}
  shell.openPath(logDir());
});

ipcMain.handle('openProxySettings', async () => {
  shell.openExternal('ms-settings:network-proxy');
});

/* ---------------- 托盘 ---------------- */
function showWindow(view) {
  if (!win || win.isDestroyed()) {
    try { createWindow(view); markStartup('lazy-window'); } catch (e) { logLine('ERROR', 'createWindow lazy: ' + e.message); }
    return;
  }
  if (win.isMinimized()) win.restore();
  try {
    const b = win.getBounds();
    writeSettings({ uiVersion: app.getVersion(), windowBounds: { x: b.x, y: b.y, width: b.width, height: b.height } });
  } catch (e) {}
  win.show();
  win.focus();
  if (view) {
    try { win.webContents.send('switch-view', view); } catch (e) {}
  }
}

function createTray() {
  if (tray) return;
  const iconPath = path.join(__dirname, 'icon.ico');
  let img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) {
    img = nativeImage.createFromPath(path.join(__dirname, 'renderer', 'logo.png'));
  }
  tray = new Tray(img);
  tray.setToolTip('安全卫士 · 网络修复 / 垃圾清理');

  const menu = Menu.buildFromTemplate([
    { label: '打开主界面', click: () => showWindow() },
    { type: 'separator' },
    { label: '网络修复', click: () => showWindow('network') },
    { label: '垃圾清理', click: () => showWindow('clean') },
    { label: '系统管理', click: () => showWindow('sys') },
    { label: '设置', click: () => showWindow('settings') },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', () => showWindow());
  tray.on('click', () => showWindow());
}

app.on('before-quit', () => { isQuitting = true; });

// 单实例：重复启动时唤出已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // 单实例锁没拿到：正常情况是已有实例在跑（双击图标只会激活旧窗口）。
  // 但如果上一个实例被强杀（任务管理器/安装升级），Windows 里可能残留一个"僵尸"进程
  // 一直握着锁，表现为"双击没反应 / 开机自启没生效"。这里至少留下证据，便于排查。
  try {
    const pids = [];
    const out = require('child_process').execFileSync('tasklist', ['/FI', 'IMAGENAME eq 安全卫士.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    for (const line of String(out).split(/\r?\n/)) {
      const m = /^"[^"]*","(\d+)"/.exec(line.trim());
      if (m) pids.push(m[1]);
    }
    logLine('WARN', 'second instance: lock held by pid ' + (pids.join(',') || 'unknown') + '，可能残留未退出');
  } catch (e) { /* 忽略 */ }
  app.quit();
} else {
  app.on('second-instance', (event, argv) => showWindow(parseViewArg(argv)));
  logLine('INFO', 'app start v' + app.getVersion());
}

app.whenReady().then(() => {
  markStartup('app-ready');
  // 任务表变化 -> task-updated 推送（渲染层保留 5s 轮询兜底，不依赖心跳）
  try { registerTaskPush(); } catch (e) { logLine('ERROR', 'registerTaskPush: ' + e.message); }
  const hiddenBoot = process.argv.includes('--hidden');
  if (!hiddenBoot) {
    createWindow();
    markStartup('window-created');
  } else {
    // 开机自启：只建托盘，窗口等用户点开再创建，避免启动时读 asar/渲染进程
    try { createTray(); } catch (e) { logLine('ERROR', 'createTray(hidden): ' + e.message); }
    markStartup('hidden-tray-ready');
  }
  setTimeout(() => { try { applyNetScanSchedule(); } catch (e) {} }, 2000);
  setTimeout(() => { autoCheckUpdate(); }, 6000);
  // 网卡看护：安装计划任务（5 分钟一次），并立即自检一次
  setTimeout(async () => {
    try { await runPSJson('netguard-install.ps1', ['-AppPath', process.execPath], false); } catch (e) {}
    try { await runPSJson('netguard.ps1', [], false); } catch (e) {}
  }, 4000);
  setTimeout(() => { try { syncAutostart(); } catch (e) { logLine('ERROR', 'syncAutostart: ' + e.message); } }, 2500);
  if (!hiddenBoot) setTimeout(() => { try { createTray(); } catch (e) { logLine('ERROR', 'createTray: ' + e.message); } }, 1500);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showWindow();
  });
});

app.on('window-all-closed', () => {
  // 有托盘时常驻后台，只有显式退出才结束进程
  if (isQuitting && process.platform !== 'darwin') app.quit();
});
