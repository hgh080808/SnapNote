/* Electron preload - 安全暴露云端请求 / 文件保存能力 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  cloudFetch: (url, opts) => ipcRenderer.invoke('cloud-fetch', url, opts),
  // files: [{name, data, enc:'utf8'|'base64'}]，主进程弹目录选择框后统一落盘
  saveFiles: (files, label) => ipcRenderer.invoke('save-files', files, label)
});
