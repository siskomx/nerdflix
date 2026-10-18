// Prompt dialog: hands the typed answer (or null) back to the main process.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("pr", { done: (v) => ipcRenderer.send("prompt:done", v) });
