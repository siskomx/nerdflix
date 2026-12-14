const { app, BrowserWindow, dialog, ipcMain, net, protocol, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { createInterface } = require("node:readline");

const directory = join(__dirname, "device-web");
const page = "nerdflix-local://device/local.html";
const assets = new Set(["local.html", "local.js", "device-library.js", "device-library.css", "library-engine.js",
  "library-wasm/library_core.js", "library-wasm/library_core_bg.wasm"]);
protocol.registerSchemesAsPrivileged([{ scheme: "nerdflix-local", privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true,
} }]);
app.whenReady().then(() => protocol.handle("nerdflix-local", request => {
  const url = new URL(request.url);
  const file = url.pathname.slice(1);
  if (url.host !== "device" || !assets.has(file)) return new Response("", { status: 404 });
  return net.fetch(pathToFileURL(join(directory, file)).href);
}));
let helper, deviceWindow, browserWindow, sequence = 0;

function runtime() {
  const name = process.platform === "win32" ? "nerdflix-agent.exe" : "nerdflix-agent";
  const candidates = [join(process.resourcesPath, "native-runtime", name), join(__dirname, "native-runtime", name)];
  return candidates.find(existsSync);
}

function startHelper() {
  if (helper) return helper;
  const binary = runtime();
  if (!binary) throw Error("The Nerdflix device library helper is unavailable.");
  const child = spawn(binary, ["--device-library", join(app.getPath("userData"), "private-device")],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map();
  let ready, rejectReady;
  const started = new Promise((resolve, reject) => { ready = resolve; rejectReady = reject; });
  const handle = { child, pending, started };
  helper = handle;
  const startup = setTimeout(() => {
    rejectReady(Error("Device library helper did not start."));
    child.kill();
  }, 10_000);
  const stream = createInterface({ input: child.stdout });
  stream.on("line", line => {
    if (line.length > 8 << 20) return child.kill();
    let data;
    try { data = JSON.parse(line); } catch { return; }
    if (data.ready) { clearTimeout(startup); ready(); return; }
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    clearTimeout(entry.timer);
    if (data.error) entry.reject(Error(data.error));
    else entry.resolve(data.value);
  });
  const closed = () => {
    clearTimeout(startup);
    const error = Error("Device library helper closed.");
    rejectReady(error);
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    if (helper === handle) helper = null;
  };
  child.once("error", closed);
  child.once("exit", closed);
  child.stdin.on("error", () => child.kill());
  return handle;
}

async function action(method, args, chosenFolder) {
  const { child, pending, started } = startHelper();
  await started;
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(Error("Device library did not answer.")); }, 120_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, method, args, chosenFolder }) + "\n", error => {
      if (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  });
}

function openDevice() {
  if (deviceWindow && !deviceWindow.isDestroyed()) { deviceWindow.focus(); return; }
  if (!existsSync(join(directory, "local.html")) || !runtime()) {
    dialog.showErrorBox("On this device", "The shared device page or Rust helper is unavailable in this build.");
    return;
  }
  const window = new BrowserWindow({
    width: 1050, height: 720, title: "On this device · Nerdflix",
    webPreferences: { preload: join(__dirname, "device-preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  deviceWindow = window;
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => { if (url !== page) event.preventDefault(); });
  window.on("closed", () => { if (deviceWindow === window) deviceWindow = null; });
  window.loadURL(page);
}

function externalAddress(raw) {
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

async function permit(raw, from, redirect = false) {
  const result = await action("batch", { request: { version: 1, generation: 1, op: "browser_navigation",
    url: raw, page: from || null, shield: true, redirect } });
  return result.result?.allowed ? result.result.url : null;
}

async function openBrowser(raw = "https://duckduckgo.com/") {
  if (!runtime()) {
    const url = externalAddress(raw);
    if (url) await shell.openExternal(url);
    return;
  }
  const url = await permit(raw);
  if (!url) return;
  if (browserWindow && !browserWindow.isDestroyed()) {
    await browserWindow.loadURL(url);
    browserWindow.focus();
    return;
  }
  const partition = session.fromPartition("persist:nerdflix-isolated-browser");
  partition.setPermissionRequestHandler((_contents, access, answer) => answer(access === "fullscreen"));
  partition.setPermissionCheckHandler((_contents, access) => access === "fullscreen");
  const window = new BrowserWindow({
    width: 1100, height: 740, title: "Nerdflix Browser",
    webPreferences: { session: partition, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  browserWindow = window;
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  let generation = 0;
  function filter(event, address, redirect) {
    event.preventDefault();
    const expected = ++generation, from = contents.getURL();
    permit(address, from, redirect).then(allowed => {
      if (expected === generation && allowed && !contents.isDestroyed()) return contents.loadURL(allowed);
    }).catch(() => {});
  }
  contents.on("will-navigate", (event, address) => filter(event, address, false));
  contents.on("will-redirect", (event, address) => filter(event, address, true));
  window.on("closed", () => { if (browserWindow === window) browserWindow = null; });
  await window.loadURL(url).catch(() => {});
}

function register(currentPlayer) {
  function trusted(event) {
    const window = currentPlayer();
    return window && event.sender === window.webContents && event.senderFrame === event.sender.mainFrame
      && !!externalAddress(event.senderFrame.url);
  }
  ipcMain.handle("device:open", event => {
    if (!trusted(event)) throw Error("Open Nerdflix first.");
    openDevice();
  });
  ipcMain.handle("isolated-browser:open", (event, address) => {
    if (!trusted(event)) throw Error("Open Nerdflix first.");
    return openBrowser(address);
  });
  ipcMain.handle("device:call", async (event, method, args) => {
    if (event.sender !== deviceWindow?.webContents || event.senderFrame !== event.sender.mainFrame
        || event.senderFrame.url !== page) {
      throw Error("Open the bundled device library.");
    }
    if (!["list", "add", "remove", "scan", "items", "url", "batch"].includes(method)) {
      throw Error("Unsupported device request.");
    }
    let chosen;
    if (method === "add") {
      const selected = await dialog.showOpenDialog(deviceWindow, { properties: ["openDirectory"] });
      if (selected.canceled) return {};
      chosen = selected.filePaths[0];
    }
    return action(method, args, chosen);
  });
  app.on("before-quit", () => helper?.child.stdin.end());
}

module.exports = { register, openDevice, openBrowser };
