const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("nerdflixBrowserChrome", Object.freeze({
  control: (command, value) => ipcRenderer.invoke("isolated-browser:control", command, value),
}));
