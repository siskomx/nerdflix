// Only the local upload.html gets this: it can read local file paths and start uploads.
const { contextBridge, ipcRenderer, webUtils } = require("electron");
contextBridge.exposeInMainWorld("hmp", {
  libraries: () => ipcRenderer.invoke("up:libs"),
  ripDrives: () => ipcRenderer.invoke("rip:drives"),
  ripScan: (drive) => ipcRenderer.invoke("rip:scan", drive),
  rip: (library, drive, opts) => ipcRenderer.invoke("rip:start", library, drive, opts),
  onRip: (cb) => ipcRenderer.on("rip:event", (_e, m) => cb(m)),
  tools: () => ipcRenderer.invoke("up:tools"),
  install: (name) => ipcRenderer.invoke("up:install", name),
  pick: () => ipcRenderer.invoke("up:pick"),
  upload: (library, paths) => ipcRenderer.invoke("up:start", library, paths),
  pathOf: (file) => webUtils.getPathForFile(file),
  onProgress: (cb) => ipcRenderer.on("up:progress", (_e, m) => cb(m)),
});
