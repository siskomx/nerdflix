// Only the local share.html gets this: it can start and stop sharing, nothing else.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("hmp", {
  get: () => ipcRenderer.invoke("share:get"),
  find: () => ipcRenderer.invoke("share:find"),
  start: (cfg) => ipcRenderer.invoke("share:start", cfg),
  addFolder: () => ipcRenderer.invoke("share:addFolder"),
  removeFolder: (name) => ipcRenderer.invoke("share:removeFolder", String(name)),
  installFfmpeg: () => ipcRenderer.invoke("share:installFfmpeg"),
  stop: () => ipcRenderer.invoke("share:stop"),
  onEvent: (cb) => ipcRenderer.on("share:event", (_e, m) => cb(m)),
});
