const { app, BrowserWindow, WebContentsView, dialog, ipcMain, net, protocol, session } = require("electron");
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { createBrowserFilter, loadCachedHosts, refreshHosts } = require("./adblock");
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
const browserChrome = pathToFileURL(join(__dirname, "browser.html")).href;
const browserBarHeight = 54;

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
  if (typeof raw !== "string" || raw.length > 2000 || /[\x00-\x1f\x7f]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

// Preferred on Windows: the WebView2 helper (webview2/), the system's Edge engine, so Widevine DRM sites play.
// Without it (dev checkout, other platforms) the isolated Electron window below is used.
let edge, browserFilter, libraryPlayer;
const bookmarkScript = require("node:fs").readFileSync(join(__dirname, "profile-bookmarks.js"), "utf8");
async function bookmarks(request) {
  const player = libraryPlayer()?.webContents;
  if (!player || player.isDestroyed() || !externalAddress(player.getURL()))
    return { error: "Open a signed-in Nerdflix library first." };
  try {
    const origin = new URL(player.getURL()).origin;
    const script = "location.origin === " + JSON.stringify(origin) + " && " + bookmarkScript + "(" + JSON.stringify(request) + ")";
    return await player.executeJavaScript(script) || { error: "Reopen the library." };
  } catch {
    return { error: "Open a signed-in Nerdflix library first." };
  }
}
async function openEdge(url, hosts) {
  if (edge) {
    const running = edge;
    if (!(await running.ready) || running.child.exitCode !== null || running.child.killed) return false;
    running.child.stdin.write(url + "\n");
    return true;
  }
  if (process.platform !== "win32") return false;
  const base = app.isPackaged ? join(process.resourcesPath, "webview2") : join(__dirname, "webview2", "out");
  const exe = join(base, "NerdflixBrowser.exe");
  if (!existsSync(exe) || !existsSync(join(base, "nerdflix_browser_filter.dll"))) return false;
  const child = spawn(exe, [hosts, url], { stdio: ["pipe", "pipe", "ignore"] });
  let started;
  const running = edge = { child, ready: new Promise(resolve => { started = resolve; }) };
  const timer = setTimeout(() => { child.kill(); started(false); }, 10_000);
  const output = createInterface({ input: child.stdout });
  output.on("line", line => {
    if (line.startsWith("marks:") && line.length < 65536) {
      let request;
      try { request = JSON.parse(Buffer.from(line.slice(6), "base64").toString("utf8")); }
      catch { return; }
      void bookmarks(request).then(result => {
        if (edge === running && child.stdin.writable) {
          const encoded = Buffer.from(JSON.stringify(result)).toString("base64");
          child.stdin.write("!marks:" + encoded + "\n");
        }
      });
      return;
    }
    if (line !== "ready") return;
    clearTimeout(timer);
    started(true);
  });
  function closed() {
    clearTimeout(timer);
    started(false);
    if (edge === running) edge = undefined;
  }
  child.once("error", closed);
  child.once("exit", closed);
  child.stdin.on("error", () => child.kill());
  return running.ready;
}

async function openBrowser(raw = "https://duckduckgo.com/") {
  const address = externalAddress(raw);
  if (!address) return;
  const hosts = join(app.getPath("userData"), "adhosts.txt");
  if (!browserFilter) {
    const filterDirectory = app.isPackaged
      ? join(process.resourcesPath, "app.asar.unpacked", "device-web", "library-wasm")
      : join(__dirname, "device-web", "library-wasm");
    browserFilter = createBrowserFilter(filterDirectory).then(async filter => {
      if (!(await loadCachedHosts(hosts, filter))) {
        void refreshHosts(hosts, filter).then(async updated => {
          const running = edge;
          if (updated && running && await running.ready && !running.child.killed && running.child.exitCode === null) {
            running.child.stdin.write("!reload-hosts\n");
          }
        });
      }
      return filter;
    }).catch(error => { browserFilter = undefined; throw error; });
  }
  const filter = await browserFilter;
  if (!browserWindow && await openEdge(address, hosts)) return;
  const url = filter.navigation(address, browserWindow?.shield ?? true);
  if (!url) return;
  if (browserWindow) {
    void browserWindow.contents.loadURL(url).catch(() => {});
    browserWindow.window.focus();
    return;
  }
  const partition = session.fromPartition("persist:nerdflix-isolated-browser");
  partition.setPermissionRequestHandler((_contents, access, answer) => answer(access === "fullscreen"));
  partition.setPermissionCheckHandler((_contents, access) => access === "fullscreen");
  const window = new BrowserWindow({
    width: 1100, height: 740, title: "Nerdflix Browser",
    minWidth: 500, minHeight: 300,
    webPreferences: { preload: join(__dirname, "browser-preload.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const view = new WebContentsView({
    webPreferences: { session: partition, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const contents = view.webContents;
  const browser = browserWindow = { window, contents, filter, shield: true };
  window.contentView.addChildView(view);
  function resize() {
    const [width, height] = window.getContentSize();
    view.setBounds({ x: 0, y: browserBarHeight, width, height: Math.max(0, height - browserBarHeight) });
  }
  resize();
  window.on("resize", resize);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  let previous;
  contents.on("will-navigate", (event, next) => {
    if (!filter.navigation(next, browser.shield)) event.preventDefault();
  });
  contents.on("did-start-navigation", (_event, next, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) previous = next;
  });
  contents.on("will-redirect", (event, next, _inPlace, mainFrame) => {
    if (!filter.navigation(next, browser.shield, mainFrame ? previous : null, mainFrame)) event.preventDefault();
    else if (mainFrame) previous = next;
  });
  partition.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (request, respond) => {
    const cancel = request.resourceType === "mainFrame"
      ? !filter.navigation(request.url, browser.shield)
      : browser.shield && filter.blocked(request.url);
    respond({ cancel });
  });
  window.on("closed", () => {
    if (browserWindow === browser) browserWindow = null;
    if (!contents.isDestroyed()) contents.close();
    partition.webRequest.onBeforeRequest(null);
  });
  void window.loadURL(browserChrome);
  await contents.loadURL(url).catch(() => {});
}

function register(currentPlayer) {
  libraryPlayer = currentPlayer;
  function trusted(event) {
    const window = currentPlayer();
    return window && event.sender === window.webContents && event.senderFrame === event.sender.mainFrame
      && !!externalAddress(event.senderFrame.url);
  }
  const offline = pathToFileURL(join(__dirname, "offline.html")).href; // the library plays without the server
  ipcMain.handle("device:open", event => {
    if (!trusted(event) && event.senderFrame?.url !== offline) throw Error("Open Nerdflix first.");
    openDevice();
  });
  ipcMain.handle("isolated-browser:open", (event, address) => {
    if (!trusted(event)) throw Error("Open Nerdflix first.");
    return openBrowser(address);
  });
  ipcMain.handle("isolated-browser:control", async (event, command, value) => {
    const browser = browserWindow;
    if (event.sender !== browser?.window.webContents || event.senderFrame !== event.sender.mainFrame
        || event.senderFrame.url !== browserChrome) throw Error("Open the Nerdflix browser toolbar.");
    const { contents } = browser;
    const history = contents.navigationHistory;
    switch (command) {
      case "bookmarks": return bookmarks(JSON.parse(value));
      case "navigate": {
        const address = externalAddress(value);
        const url = address && browser.filter.navigation(address, browser.shield);
        if (!url) throw Error("Invalid or blocked address.");
        if (!contents.isDestroyed()) void contents.loadURL(url).catch(() => {});
        break;
      }
      case "back": if (history.canGoBack()) history.goBack(); break;
      case "forward": if (history.canGoForward()) history.goForward(); break;
      case "reload": contents.reload(); break;
      case "shield": browser.shield = !browser.shield; contents.reload(); break;
      case "status": break;
      default: throw Error("Unsupported browser control.");
    }
    return { address: contents.getURL(), back: history.canGoBack(), forward: history.canGoForward(), shield: browser.shield };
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
  app.on("before-quit", () => { helper?.child.stdin.end(); edge?.child.kill(); });
}

module.exports = { register, openDevice, openBrowser };
