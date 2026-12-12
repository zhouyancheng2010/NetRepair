const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // 网络修复
  scan: () => ipcRenderer.invoke('scan'),
  fix: (id) => ipcRenderer.invoke('fix', id),
  fixAll: () => ipcRenderer.invoke('fixAll'),

  // 垃圾清理
  cleanScan: () => ipcRenderer.invoke('cleanScan'),
  clean: (ids) => ipcRenderer.invoke('clean', ids),
  onCleanProgress: (cb) => {
    ipcRenderer.on('clean-progress', (event, payload) => cb(payload));
  },

  // 托盘 => 切换视图
  onSwitchView: (cb) => { ipcRenderer.on('switch-view', (e, v) => cb(v)); },

  // 大小估算
  estimate: (id) => ipcRenderer.invoke('estimate', id),

  // 安全检查
  secAudit: () => ipcRenderer.invoke('secAudit'),
  resetWindowBounds: () => ipcRenderer.invoke('resetWindowBounds'),
  harden: (a) => ipcRenderer.invoke('harden', a),

  // 设备清单
  deviceBook: () => ipcRenderer.invoke('deviceBook'),
  deviceExport: (f) => ipcRenderer.invoke('deviceExport', f),
  deviceUpload: (c) => ipcRenderer.invoke('deviceUpload', c),
  vulnScan: (ip) => ipcRenderer.invoke('vulnScan', ip),
  onDevicesUpdated: (cb) => { ipcRenderer.on('net-devices-updated', (e, v) => cb(v)); },

  // 端口扫描 / 连接
  portScan: (o) => ipcRenderer.invoke('portScan', o),
  conns: () => ipcRenderer.invoke('conns'),
  onScanProgress: (cb) => { ipcRenderer.on('scan-progress', (e, v) => cb(v)); },

  // 蓝屏
  bsodScan: () => ipcRenderer.invoke('bsodScan'),
  bsodFix: (a) => ipcRenderer.invoke('bsodFix', a),

  // 绿盾驱动
  ldStatus: () => ipcRenderer.invoke('ldStatus'),
  ldCtl: (a) => ipcRenderer.invoke('ldCtl', a),

  // 系统（进程 / 服务）
  procList: () => ipcRenderer.invoke('procList'),
  procKill: (pid) => ipcRenderer.invoke('procKill', pid),
  svcList: () => ipcRenderer.invoke('svcList'),
  svcCtl: (spec) => ipcRenderer.invoke('svcCtl', spec),

  // 窗口拖动（按住内容区任意位置）
  startDrag: () => ipcRenderer.send('win-drag-start'),
  endDrag: () => ipcRenderer.send('win-drag-end'),

  // 网络管理
  netInfo: () => ipcRenderer.invoke('netInfo'),
  publicIp: () => ipcRenderer.invoke('publicIp'),
  lanScan: (o) => ipcRenderer.invoke('lanScan', o),
  speedTest: (o) => ipcRenderer.invoke('speedTest', o),
  netPorts: () => ipcRenderer.invoke('netPorts'),
  netWifi: () => ipcRenderer.invoke('netWifi'),
  wakeOnLan: (mac) => ipcRenderer.invoke('wakeOnLan', mac),

  // 大文件
  bigFiles: (opts) => ipcRenderer.invoke('bigFiles', opts),
  listDrives: () => ipcRenderer.invoke('listDrives'),
  showInFolder: (p) => ipcRenderer.invoke('showInFolder', p),
  trashFiles: (paths) => ipcRenderer.invoke('trashFiles', paths),
  onBigProgress: (cb) => { ipcRenderer.on('big-progress', (e, v) => cb(v)); },

  // 资源管理器集成
  getClassicMenu: () => ipcRenderer.invoke('getClassicMenu'),
  setClassicMenu: (v) => ipcRenderer.invoke('setClassicMenu', v),
  restartExplorer: () => ipcRenderer.invoke('restartExplorer'),

  // 系统防护
  secScan: () => ipcRenderer.invoke('secScan'),

  // 设置
  getSettings: () => ipcRenderer.invoke('getSettings'),
  setSettings: (obj) => ipcRenderer.invoke('setSettings', obj),
  getAutostart: () => ipcRenderer.invoke('getAutostart'),
  autostartStatus: () => ipcRenderer.invoke('autostartStatus'),
  autostartRepair: () => ipcRenderer.invoke('autostartRepair'),
  getAutostartOpen: () => ipcRenderer.invoke('getAutostartOpen'),
  setAutostartOpen: (on) => ipcRenderer.invoke('setAutostartOpen', on),
  setAutostart: (v) => ipcRenderer.invoke('setAutostart', v),
  coreVersion: () => ipcRenderer.invoke('coreVersion'),
  buildInfo: () => ipcRenderer.invoke('buildInfo'),

  // 系统
  // 共享 / 用户 / 凭据
  smbStatus: () => ipcRenderer.invoke('smbStatus'),
  smbAction: (req) => ipcRenderer.invoke('smbAction', req),
  smbExport: (opts) => ipcRenderer.invoke('smbExport', opts),
  smbTest: (req) => ipcRenderer.invoke('smbTest', req),
  smbImport: (opts) => ipcRenderer.invoke('smbImport', opts),
  usersStatus: () => ipcRenderer.invoke('usersStatus'),
  usersAction: (req) => ipcRenderer.invoke('usersAction', req),
  usersExport: () => ipcRenderer.invoke('usersExport'),
  usersImport: (opts) => ipcRenderer.invoke('usersImport', opts),
  usersImportCsv: (opts) => ipcRenderer.invoke('usersImportCsv', opts),
  credStatus: () => ipcRenderer.invoke('credStatus'),
  credAction: (req) => ipcRenderer.invoke('credAction', req),
  credExport: (opts) => ipcRenderer.invoke('credExport', opts),
  credImport: (opts) => ipcRenderer.invoke('credImport', opts),
  cryptRun: (req) => ipcRenderer.invoke('cryptRun', req),
  cryptVerify: (req) => ipcRenderer.invoke('cryptVerify', req),
  cryptCiphers: () => ipcRenderer.invoke('cryptCiphers'),
  cryptAutoTry: (req) => ipcRenderer.invoke('cryptAutoTry', req),
  cryptojsStep: (req) => ipcRenderer.invoke('cryptojsStep', req),
  schemeExportFile: (req) => ipcRenderer.invoke('schemeExportFile', req),
  schemeImportFile: () => ipcRenderer.invoke('schemeImportFile'),
  rsaInspect: (req) => ipcRenderer.invoke('rsaInspect', req),
  updateCheck: () => ipcRenderer.invoke('updateCheck'),
  updateDownload: () => ipcRenderer.invoke('updateDownload'),
  updateInstall: () => ipcRenderer.invoke('updateInstall'),
  updateFromFile: () => ipcRenderer.invoke('updateFromFile'),
  diagExport: () => ipcRenderer.invoke('diagExport'),
  dockerReclaim: (opts) => ipcRenderer.invoke('dockerReclaim', opts),
  tasksList: () => ipcRenderer.invoke('tasksList'),
  taskCancel: (id) => ipcRenderer.invoke('taskCancel', id),
  tasksClear: () => ipcRenderer.invoke('tasksClear'),
  // 任务中心推送：回调 ({ id, patch })，返回取消订阅函数；渲染层按 5s 轮询兜底
  onTaskUpdated: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('task-updated', h); return () => ipcRenderer.removeListener('task-updated', h); },
  deepCleanScan: () => ipcRenderer.invoke('deepCleanScan'),
  deepCleanRun: (keys) => ipcRenderer.invoke('deepCleanRun', keys),
  recoveryList: () => ipcRenderer.invoke('recoveryList'),
  recoveryRestore: (id) => ipcRenderer.invoke('recoveryRestore', id),
  recoveryPurge: (opts) => ipcRenderer.invoke('recoveryPurge', opts),
  settingsExport: () => ipcRenderer.invoke('settingsExport'),
  settingsImport: () => ipcRenderer.invoke('settingsImport'),
  auditExport: () => ipcRenderer.invoke('auditExport'),
  auditQuery: (o) => ipcRenderer.invoke('auditQuery', o),
  auditVerify: () => ipcRenderer.invoke('auditVerify'),
  consentStatus: () => ipcRenderer.invoke('consentStatus'),
  consentAccept: () => ipcRenderer.invoke('consentAccept'),
  onUpdateProgress: (cb) => ipcRenderer.on('update-progress', (e, d) => cb(d)),
  onUpdateAvailable: (cb) => ipcRenderer.on('update-available', (e, d) => cb(d)),
  qaStatus: () => ipcRenderer.invoke('qaStatus'),
  qaBackup: () => ipcRenderer.invoke('qaBackup'),
  qaAutoTask: (req) => ipcRenderer.invoke('qaAutoTask', req),
  qaSetMirror: (req) => ipcRenderer.invoke('qaSetMirror', req),
  qaOpenDir: () => ipcRenderer.invoke('qaOpenDir'),
  qaImportRestore: () => ipcRenderer.invoke('qaImportRestore'),
  qaRestore: (req) => ipcRenderer.invoke('qaRestore', req),
  powerStatus: () => ipcRenderer.invoke('powerStatus'),
  powerApply: () => ipcRenderer.invoke('powerApply'),
  powerKill: (req) => ipcRenderer.invoke('powerKill', req),
  ctxBatch: (req) => ipcRenderer.invoke('ctxBatch', req),
  ctxScan: () => ipcRenderer.invoke('ctxScan'),
  ctxDisable: (req) => ipcRenderer.invoke('ctxDisable', req),
  ctxEnable: (req) => ipcRenderer.invoke('ctxEnable', req),
  ctxRestoreAll: () => ipcRenderer.invoke('ctxRestoreAll'),
  ctxLock: (req) => ipcRenderer.invoke('ctxLock', req),
  ctxUnlock: (req) => ipcRenderer.invoke('ctxUnlock', req),
  ctxRecheck: () => ipcRenderer.invoke('ctxRecheck'),
  ctxEnableKey: (req) => ipcRenderer.invoke('ctxEnableKey', req),
  ctxLockKey: (req) => ipcRenderer.invoke('ctxLockKey', req),
  ctxUnlockKey: (req) => ipcRenderer.invoke('ctxUnlockKey', req),
  rsaCompareSignature: (req) => ipcRenderer.invoke('rsaCompareSignature', req),
  rsaExplain: () => ipcRenderer.invoke('rsaExplain'),
  capOpen: (opts) => ipcRenderer.invoke('capOpen', opts),
  capNavigate: (opts) => ipcRenderer.invoke('capNavigate', opts),
  capBack: () => ipcRenderer.invoke('capBack'),
  capForward: () => ipcRenderer.invoke('capForward'),
  capReload: () => ipcRenderer.invoke('capReload'),
  capClose: () => ipcRenderer.invoke('capClose'),
  capExportHar: (har) => ipcRenderer.invoke('capExportHar', har),
  onCapEvent: (cb) => { ipcRenderer.on('cap-event', (e, d) => cb(d)); },
  printerStatus: () => ipcRenderer.invoke('printerStatus'),
  printerAction: (req) => ipcRenderer.invoke('printerAction', req),
  startupStatus: () => ipcRenderer.invoke('startupStatus'),
  startupAction: (req) => ipcRenderer.invoke('startupAction', req),
  snapshotExport: (opts) => ipcRenderer.invoke('snapshotExport', opts),
  snapshotImport: (opts) => ipcRenderer.invoke('snapshotImport', opts),
  copyText: (t) => ipcRenderer.invoke('copyText', t),
  openPath: (p) => ipcRenderer.invoke('openPath', p),
  openExternal: (u) => ipcRenderer.invoke('openExternal', u),

  openLogs: () => ipcRenderer.invoke('openLogs'),
  openHosts: () => ipcRenderer.invoke('openHosts'),
  openProxySettings: () => ipcRenderer.invoke('openProxySettings')
});
