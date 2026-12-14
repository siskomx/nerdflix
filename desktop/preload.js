// Main window + setup page: only the server-address check. The remote web UI is loaded here, so nothing powerful may be exposed.
const { contextBridge, ipcRenderer, webFrame } = require("electron");
contextBridge.exposeInMainWorld("NerdflixDeviceLauncher", { open: () => ipcRenderer.invoke("device:open") });
contextBridge.exposeInMainWorld("NerdflixBrowser", { open: url => ipcRenderer.invoke("isolated-browser:open", url) });
contextBridge.exposeInMainWorld("hmp", { promptSync: (m, d) => ipcRenderer.sendSync("prompt", String(m ?? ""), String(d ?? "")), connect: (url) => ipcRenderer.invoke("connect", url), discover: () => ipcRenderer.invoke("discover") });
// Electron has no window.prompt (the web UI uses it for names, PINs, keys): answer it with a small dialog.
webFrame.executeJavaScript("window.prompt = (m, d) => window.hmp.promptSync(m, d)");
