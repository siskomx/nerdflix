const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hmpLocal", {
  call: (method, args) => ipcRenderer.invoke("device:call", method, args),
});
