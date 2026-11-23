const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('capShell', {
  onInit: (cb) => ipcRenderer.on('cap-init', (e, d) => cb(d)),
  onCmd: (cb) => ipcRenderer.on('cap-cmd', (e, d) => cb(d)),
  tabCreated: (id, url) => ipcRenderer.send('cap-tab-created', { id, url }),
  ready: () => ipcRenderer.send('cap-shell-ready'),
  getBookmarks: () => ipcRenderer.invoke('cap-bookmarks-get'),
  getFavicons: () => ipcRenderer.invoke('cap-favicons-get'),
  setFavicon: (host, url) => ipcRenderer.invoke('cap-favicon-set', { host, url }),
  openDevtools: (id) => ipcRenderer.invoke('cap-open-devtools', { id }),
  inspect: (id, x, y) => ipcRenderer.invoke('cap-inspect', { id, x, y }),
  setBookmarks: (list) => ipcRenderer.invoke('cap-bookmarks-set', list),
  onDownload: (cb) => ipcRenderer.on('cap-download', (e, d) => cb(d)),
  downloadAction: (id, act) => ipcRenderer.invoke('cap-download-action', { id, act }),
  addBookmark: (url, title) => ipcRenderer.invoke('cap-bookmarks-add', { url, title }),
  log: (m) => ipcRenderer.send('cap-log', m)
});
