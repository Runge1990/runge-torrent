const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  isDesktop: true,
  platform: process.platform,
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-max'),
  close: () => ipcRenderer.send('win:close'),
  isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
  onMaximizeChange: (cb) => {
    ipcRenderer.on('win:maximized', (_e, value) => cb(value));
  },
  /** 打开系统文件选择框，返回本地绝对路径数组 */
  pickMediaFiles: () => ipcRenderer.invoke('dialog:pick-media'),
  /** 选择下载存放目录 */
  pickFolder: () => ipcRenderer.invoke('dialog:pick-folder'),
  /** 监听剪贴板里出现的磁力链接 */
  onClipboardMagnet: (cb) => {
    ipcRenderer.on('clipboard:magnet', (_e, magnet) => cb(magnet));
  },
  /** 拖进窗口的文件 -> 本地绝对路径（Electron 33 用 webUtils） */
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
});
