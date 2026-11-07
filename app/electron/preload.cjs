/**
 * preload.cjs — 渲染进程与主进程之间的唯一桥
 *
 * 只暴露一个 api()，不暴露 ipcRenderer 本体。
 * 用 CJS 是因为沙箱化的 preload 只支持 CommonJS。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bili', {
  /** @param {string} path 例如 /api/status @param {object|null} body POST 用 */
  api: (path, body) => ipcRenderer.invoke('api', path, body ?? null),
  /** 导出到用户选的文件（原生保存对话框，不经过浏览器下载目录） */
  exportData: () => ipcRenderer.invoke('export-data'),
  /** 选文件并导入 */
  importData: (mode) => ipcRenderer.invoke('import-data', mode),
  /** 重启程序（主进程会先落盘再退出；抓取中的任务会被中断） */
  restart: () => ipcRenderer.invoke('restart'),
});
