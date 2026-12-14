// Thin desktop shell: a window around the server's web UI, with a tray icon and OS media keys.
// Media keys need no code here: Chromium routes them to the page's Media Session handlers (web/player.js).
const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell, dialog, safeStorage, powerSaveBlocker } = require("electron");
const device = require("./device");
device.register(() => win);
const { readFileSync, writeFileSync, mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, basename } = require("node:path");
const { listLibraries, uploadFile, scan } = require("./uploader");
const { checkTools } = require("./tools");
const discs = require("./discs");
const { ripCd, parseProgress, uploadName } = require("./ripper");
const updater = require("./updater");
const videorip = require("./videorip");
const { startAgent, discoverHdhr } = require("./agent");

const cfgFile = () => join(app.getPath("userData"), "server.json");
const loadCfg = () => { try { return JSON.parse(readFileSync(cfgFile(), "utf8")); } catch { return {}; } };
const loadUrl = () => process.env.HMP_SERVER || loadCfg().url || "";
const { pickEndpoint, remember, advertised } = require("./ladder");
let win, tray, upWin, shareWin, quitting = false;

// Tries the saved address, then the others the server told us about (LAN, public name); the one that answers becomes the saved primary.
async function openApp(url) {
  if (!url) return win.loadFile(join(__dirname, "setup.html"));
  const cfg = loadCfg();
  const good = process.env.HMP_SERVER ? undefined : await pickEndpoint([url, ...(cfg.alt ?? [])]);
  if (good && good !== url) { writeFileSync(cfgFile(), JSON.stringify(remember(cfg, good))); url = good; }
  return win.loadURL(url);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 800, backgroundColor: "#14161a", autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // Links to other sites open in the real browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: "deny" }; });
  // Closing hides to the tray so playback continues; Quit in the tray menu really exits.
  win.on("close", (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
  // Server unreachable: show a "retrying" page and try again, instead of a blank window.
  win.webContents.on("did-fail-load", (_e, code, _d, url, isMain) => {
    if (!isMain || code === -3 || url.startsWith("file://")) return;
    win.loadFile(join(__dirname, "offline.html"));
    setTimeout(() => { if (!win.isDestroyed() && win.webContents.getURL().endsWith("offline.html")) openApp(loadUrl()); }, 5000); // keep trying while the offline page is showing
  });
  // Once signed in, learn the server's other addresses so the ladder has something to fall back to. Origins are per address, so each one asks for sign-in once.
  win.webContents.on("did-finish-load", async () => {
    const here = win.webContents.getURL();
    if (!/^https?:/.test(here) || process.env.HMP_SERVER) return;
    try {
      const j = await win.webContents.executeJavaScript(`(async()=>{const t=localStorage.getItem("hmp_token");if(!t)return null;const r=await fetch("/api/endpoints",{headers:{authorization:"Bearer "+t}});return r.ok?r.json():null})()`);
      const known = advertised(j);
      if (known.length) writeFileSync(cfgFile(), JSON.stringify(remember(loadCfg(), new URL(here).origin, known)));
    } catch { /* offline or signed out: try again next load */ }
  });
  // Ctrl+U opens the Add-to-library window.
  win.webContents.on("before-input-event", (e, i) => { if (i.type === "keyDown" && i.control && i.key.toLowerCase() === "u") { e.preventDefault(); openUpload(); } });
  openApp(loadUrl());
}

function openUpload() {
  if (upWin && !upWin.isDestroyed()) { upWin.show(); upWin.focus(); return; }
  upWin = new BrowserWindow({
    width: 640, height: 600, backgroundColor: "#14161a", autoHideMenuBar: true, title: "Add to library",
    webPreferences: { preload: join(__dirname, "upload-preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  upWin.loadFile(join(__dirname, "upload.html"));
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(join(__dirname, "icon.png")));
  tray.setToolTip("Nerdflix");
  const show = () => { win.show(); win.focus(); };
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "On this device", click: device.openDevice },
    { label: "Browser", click: () => device.openBrowser().catch(error => dialog.showErrorBox("Browser", error.message)) },
    { label: "Show", click: show },
    { label: "Play a disc…", click: playDiscMenu },
    { label: "Play a DVD / Blu-ray folder or image…", click: playImage },
    { label: "Add files to library…  (Ctrl+U)", click: openUpload },
    { label: "Share my TV tuner…", click: openShare },
    { label: "Check for updates", click: () => checkUpdate(true) },
    { label: "Change server", click: () => { show(); win.loadFile(join(__dirname, "setup.html")); } },
    { type: "separator" },
    { label: "Quit", click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on("click", show);
}

// window.prompt for the web UI (see preload.js): a modal dialog; the page waits for the answer, null when cancelled.
ipcMain.on("prompt", (e, msg, def) => {
  if (e.sender !== win?.webContents) { e.returnValue = null; return; }
  let out = null;
  const w = new BrowserWindow({
    parent: win, modal: true, width: 460, height: 230, resizable: false, minimizable: false, maximizable: false, autoHideMenuBar: true, backgroundColor: "#14161a",
    webPreferences: { preload: join(__dirname, "prompt-preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const done = (ev, v) => { if (ev.sender === w.webContents) { out = typeof v === "string" ? v : null; w.close(); } };
  ipcMain.on("prompt:done", done);
  w.on("closed", () => { ipcMain.removeListener("prompt:done", done); e.returnValue = out; });
  w.loadFile(join(__dirname, "prompt.html"), { query: { m: msg.slice(0, 1000), d: def.slice(0, 1000) } });
});

ipcMain.handle("discover", (e) => { if (!e.senderFrame?.url.startsWith("file://")) return []; return require("./discover").discover(); });

// The setup page asks us to connect: check the address answers like our server before saving it.
ipcMain.handle("connect", async (e, raw) => {
  if (!e.senderFrame?.url.startsWith("file://")) return "Not allowed from this page."; // only the local setup page may change the server
  let url;
  try { url = new URL(raw); if (!/^https?:$/.test(url.protocol)) throw 0; } catch { return "Enter a full address starting with http:// or https://"; }
  try {
    const r = await fetch(new URL("/api/health", url), { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw 0;
  } catch { return "No Nerdflix server answered at that address."; }
  writeFileSync(cfgFile(), JSON.stringify({ url: url.origin })); // a new server: forget the old one's fallbacks
  win.loadURL(url.origin);
  return "";
});

// --- Discs: watch the optical drives and offer to play what is inserted (mpv does the playing; ripping comes later). ---
const mpvPath = () => checkTools().mpv.found;
const noMpv = () => dialog.showMessageBox({ type: "info", message: "mpv is not installed", detail: "Discs are played with mpv. Install it with:\n\nwinget install shinchiro.mpv\n\nthen try again." });
const NAMES = { dvd: "DVD", bluray: "Blu-ray disc", audio: "audio CD", data: "data disc" };
let driveList = [];
const discState = new Map(); // drive -> "dvd" | "bluray" | "audio" | ... as last seen
function playDisc(type, source) {
  const mpv = mpvPath();
  if (!mpv) return noMpv();
  if (type === "audio" || type === "data" || type === "empty") return dialog.showMessageBox({ type: "info", message: `Playing ${NAMES[type] ?? type}s isn't supported yet.`, detail: type === "audio" ? "Audio CD playback and ripping come in a later update." : "" });
  discs.play(mpv, type, source);
}
async function playDiscMenu() {
  if (!driveList.length) driveList = await discs.driveLetters();
  const found = driveList.map((d) => ({ d, e: discs.peek(d) })).filter((x) => x.e).map((x) => ({ d: x.d, type: discs.classify(x.e) }));
  if (!found.length) return dialog.showMessageBox({ type: "info", message: driveList.length ? "No disc in the drive." : "No disc drive found on this computer." });
  if (found.length === 1) return playDisc(found[0].type, found[0].d);
  const r = await dialog.showMessageBox({ message: "Which disc?", buttons: found.map((x) => `${x.d}  ${NAMES[x.type]}`).concat("Cancel"), cancelId: found.length });
  if (r.response < found.length) playDisc(found[r.response].type, found[r.response].d);
}
async function playImage() {
  const r = await dialog.showOpenDialog({ properties: ["openFile", "openDirectory"], filters: [{ name: "Disc image or VIDEO_TS / BDMV folder", extensions: ["iso", "img"] }, { name: "All files", extensions: ["*"] }] });
  if (r.canceled) return;
  const p = r.filePaths[0];
  let type = null;
  try { const e = require("node:fs").readdirSync(p); type = discs.classify(e.length === 1 ? e.concat(require("node:fs").readdirSync(join(p, e[0]))) : e); } catch { /* a file, not a folder */ }
  if (type !== "dvd" && type !== "bluray") {
    const k = await dialog.showMessageBox({ message: "What kind of disc is this?", buttons: ["DVD", "Blu-ray", "Cancel"], cancelId: 2 });
    if (k.response === 2) return;
    type = k.response === 0 ? "dvd" : "bluray";
  }
  playDisc(type, p);
}
async function startDiscWatch() {
  driveList = [...(await discs.driveLetters()), ...(process.env.HMP_EXTRA_DRIVES?.split(",").filter(Boolean) ?? [])]; // HMP_EXTRA_DRIVES: test hook, e.g. a `subst` drive
  discs.watch(driveList, async ({ drive, type }) => {
    discState.set(drive, type);
    if (!type || type === "empty") return;
    const playable = type === "dvd" || type === "bluray";
    const buttons = playable ? ["Play", "Rip to library", "Not now"] : type === "audio" ? ["Rip to library", "Not now"] : ["OK"];
    const r = await dialog.showMessageBox({ type: "question", message: `${NAMES[type]} inserted (${drive})`, buttons, defaultId: 0, cancelId: buttons.length - 1 });
    const pick = buttons[r.response];
    if (pick === "Play") playDisc(type, drive);
    else if (pick === "Rip to library") openUpload(); // the window shows the disc with its rip panel
  });
}

// --- Update: the server holds the newest installer; we ask on start (quietly) and from the tray (always answers). ---
async function checkUpdate(manual) {
  const { base, token } = await session().catch(() => ({}));
  if (!base || !token) return manual && dialog.showMessageBox({ message: "Sign in to the server first." });
  const u = await updater.check(base, token, app.getVersion());
  if (!u) return manual && dialog.showMessageBox({ message: "You are up to date.", detail: "Version " + app.getVersion() });
  const r = await dialog.showMessageBox({ type: "question", message: `Version ${u.version} is available`, detail: "The app restarts to install it.", buttons: ["Update now", "Later"], defaultId: 0, cancelId: 1 });
  if (r.response !== 0) return;
  const dest = join(mkdtempSync(join(tmpdir(), "hmp-upd-")), "setup.exe");
  try { await updater.download(base, token, dest, u.sha256); } catch (e) { return dialog.showErrorBox("Update failed", e.message); }
  require("node:child_process").spawn(dest, [], { detached: true, stdio: "ignore" }).unref();
  quitting = true; app.quit();
}

// --- Add to library: the signed-in web session's token is reused, so this works for whoever is signed in as admin. ---
// Upload IPC is for the local upload window only; the main window shows the remote web UI and must never reach it.
const fromUpload = (e) => { if (!upWin || upWin.isDestroyed() || e.sender !== upWin.webContents || !e.senderFrame?.url.startsWith("file://")) throw new Error("forbidden"); };
const session = async () => {
  const base = loadUrl();
  const token = base ? await win.webContents.executeJavaScript('localStorage.getItem("hmp_token")').catch(() => null) : null;
  return { base, token };
};
ipcMain.handle("up:libs", async (e) => {
  fromUpload(e);
  const { base, token } = await session();
  if (!base || !token) return { error: "Sign in to the server in the main window first." };
  try { return { libraries: await listLibraries(base, token) }; } catch (e) { return { error: e.message }; }
});
/** Hint shown when the server picked up nothing new after an upload (a wrong name or a library whose category does not fit the files). */
const noNew = (sc) => (sc && sc.added === 0 ? " But the server found nothing new: check the file names (e.g. Title (2020).mkv) and that this library's category fits." : "");
// Rip an audio CD: cyanrip writes FLAC files into a temp folder, they are uploaded to the chosen library, then the temp folder is deleted.
let ripping = false;
// Video discs: list the titles first so the window can offer a picker.
ipcMain.handle("rip:scan", async (e, drive) => {
  fromUpload(e);
  const exe = process.env.HMP_MAKEMKV ? process.env.HMP_MAKEMKV.split("|") : [checkTools().makemkv.found];
  if (!exe[0]) return { error: "makemkv is not installed. Install it with:  winget install GuinpinSoft.MakeMKV" };
  try { const r = await videorip.scanDisc(exe[0], exe.slice(1), drive); return { name: r.name, titles: r.titles }; } catch (err) { return { error: err.message }; }
});
ipcMain.handle("rip:drives", (e) => { fromUpload(e); return [...discState].filter(([, t]) => t === "audio" || t === "dvd" || t === "bluray").map(([drive, type]) => ({ drive, type })); });
ipcMain.handle("rip:start", async (e, library, drive, opts) => {
  fromUpload(e);
  const send = (m) => { if (!e.sender.isDestroyed()) e.sender.send("rip:event", m); };
  if (ripping) return send({ error: "A rip is already running." });
  const type = discState.get(drive);
  if (type !== "audio" && type !== "dvd" && type !== "bluray") return send({ error: "There is no ripable disc in that drive." });
  const video = type !== "audio", tool = video ? "makemkv" : "cyanrip";
  const [exe, ...prefix] = process.env[video ? "HMP_MAKEMKV" : "HMP_CYANRIP"] ? process.env[video ? "HMP_MAKEMKV" : "HMP_CYANRIP"].split("|") : [checkTools()[tool].found]; // HMP_CYANRIP / HMP_MAKEMKV="exe|arg|arg": test hooks for a stand-in ripper
  if (!exe) return send({ error: `${tool} is not installed. Install it with:  winget install ${checkTools()[tool].winget}` });
  const { base, token } = await session();
  if (!base || !token) return send({ error: "Sign in to the server in the main window first." });
  ripping = true;
  const stage = mkdtempSync(join(tmpdir(), "hmp-rip-"));
  try {
    send({ stage: "ripping", text: "Reading the disc…" });
    if (video) { // MakeMKV: the titles picked in the window, one file each (several -> "Name - S01E01.mkv" ...)
      const o = opts ?? {}, ids = Array.isArray(o.ids) ? o.ids.filter(Number.isInteger) : [];
      if (!ids.length) throw new Error("Pick at least one title.");
      const name = videorip.prettyName(String(o.name || "Disc")), d = await videorip.findDrive(exe, prefix, drive);
      if (!d) throw new Error("MakeMKV could not read a disc in that drive.");
      let cur = 0;
      const files = await videorip.ripTitles({ exe, prefix, index: d.index, ids, stage, onTitle: (i) => { cur = i; send({ stage: "ripping", text: `Title ${i + 1} of ${ids.length}`, percent: (i / ids.length) * 100 }); },
        onLine: (l) => { const t = videorip.parseProgress(l); send({ stage: "ripping", text: videorip.textOf(l), ...(t === undefined ? {} : { percent: ((cur + t / 100) / ids.length) * 100 }) }); } });
      const names = videorip.uploadNames(name, files.length, Number(o.season) || 1, Number(o.first) || 1);
      for (let i = 0; i < files.length; i++) {
        send({ stage: "uploading", text: `Uploading ${i + 1} of ${files.length}` });
        await uploadFile(base, token, library, files[i].file, undefined, undefined, names[i]);
        rmSync(files[i].file, { force: true }); // free the disk as we go: a Blu-ray title is tens of GB
      }
      const sc = await scan(base, token).catch(() => null);
      return send({ done: true, text: `Added ${files.length} title(s) as "${name}" to the library.` + noNew(sc) });
    }
    const got = await ripCd({ exe, prefix, drive, stage, eject: true, onLine: (l) => send({ stage: "ripping", text: l, ...parseProgress(l) }) });
    for (let i = 0; i < got.files.length; i++) {
      send({ stage: "uploading", text: `Uploading ${i + 1} of ${got.files.length}`, percent: (i / got.files.length) * 100 });
      await uploadFile(base, token, library, got.files[i], undefined, undefined, uploadName(got.album, got.files[i]));
    }
    const sc = await scan(base, token).catch(() => null);
    send({ done: true, text: `Added ${got.files.length} tracks from "${got.album}" to the library.` + noNew(sc) });
  } catch (err) { send({ error: err.message }); }
  finally { rmSync(stage, { recursive: true, force: true }); ripping = false; }
});
ipcMain.handle("up:tools", (e) => { fromUpload(e); return checkTools(); });
// One-click install of a missing helper: only names from tools.js, only via winget, with winget's own ids.
ipcMain.handle("up:install", (e, name) => {
  fromUpload(e);
  const t = checkTools()[name];
  if (!t) return { error: "unknown tool" };
  return new Promise((resolve) => require("node:child_process").execFile("winget", ["install", "--id", t.winget, "-e", "--silent", "--accept-package-agreements", "--accept-source-agreements"], { timeout: 600000, windowsHide: true },
    (err, out) => resolve(err && !/already installed/i.test(String(out)) ? { error: "winget failed: " + (String(out).trim().split(/\r?\n/).pop() || err.message) } : { ok: true })));
});
ipcMain.handle("up:pick", async (e) => {
  fromUpload(e);
  const r = await dialog.showOpenDialog(upWin, { properties: ["openFile", "multiSelections"], filters: [{ name: "Media", extensions: ["mkv", "mp4", "m4v", "avi", "mov", "webm", "ts", "flac", "mp3", "m4a", "ogg", "opus", "wav", "epub", "cbz"] }, { name: "All files", extensions: ["*"] }] });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle("up:start", async (e, library, paths) => {
  fromUpload(e);
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) throw new Error("bad paths");
  const send = (m) => { if (!e.sender.isDestroyed()) e.sender.send("up:progress", m); };
  const { base, token } = await session();
  if (!base || !token) return send({ all: true, error: "Sign in to the server in the main window first." });
  let ok = 0, failed = 0;
  for (const path of paths) { // one at a time: a home upload link is the bottleneck, parallel files only slow each other down
    try { await uploadFile(base, token, library, path, (sent, size) => send({ path, sent, size })); send({ path, done: true }); ok++; }
    catch (err) { failed++; send({ path, error: err.message }); }
  }
  const sc = ok ? await scan(base, token).catch(() => null) : null;
  send({ all: true, ok, failed, added: sc?.added });
});

// --- Share my TV tuner: this app dials out to the server and answers for the local HDHomeRun, transcoding here to save upload bandwidth. ---
const shareFile = () => join(app.getPath("userData"), "share.json");
const loadShare = () => { try { return JSON.parse(readFileSync(shareFile(), "utf8")); } catch { return {}; } };
const saveShare = (c) => writeFileSync(shareFile(), JSON.stringify(c));
const sealKey = (k) => { if (!safeStorage.isEncryptionAvailable()) throw new Error("no-os-encryption"); return { keyEnc: safeStorage.encryptString(k).toString("base64") }; }; // never stored in plain text
const openKey = (c) => { try { return c.keyEnc ? safeStorage.decryptString(Buffer.from(c.keyEnc, "base64")) : c.key || ""; } catch { return ""; } };
let agent, agentState = { online: false, streams: 0, error: "" }, awake;
const shareView = () => { const c = loadShare(); return { server: c.server || loadUrl(), hdhr: c.hdhr || "", folders: (c.folders || []).map((f) => ({ name: f.name, dir: f.dir })), encoder: c.encoder || "libx264", hasKey: !!openKey(c), ffmpeg: !!checkTools().ffmpeg.found, running: !!agent, ...agentState }; };
const pushShare = () => { if (shareWin && !shareWin.isDestroyed()) shareWin.webContents.send("share:event", shareView()); };
function runAgent(c) {
  agent?.stop();
  const known = [loadUrl(), ...(loadCfg().alt ?? [])]; // the sharing window's server is one of the app's own addresses: fall back to the others
  agent = startAgent({ server: c.server, alt: known.includes(c.server) ? known.filter((u) => u && u !== c.server) : [], token: openKey(c), hdhr: c.hdhr, folders: c.folders || [], encoder: c.encoder, ffmpeg: checkTools().ffmpeg.found || "ffmpeg", onEvent: (e) => { agentState = e; pushShare(); } });
  if (awake === undefined) awake = powerSaveBlocker.start("prevent-app-suspension"); // a sleeping PC cannot serve its tuner
}
function stopAgent() { agent?.stop(); agent = undefined; agentState = { online: false, streams: 0, error: "" }; if (awake !== undefined) { powerSaveBlocker.stop(awake); awake = undefined; } }
function openShare() {
  if (shareWin && !shareWin.isDestroyed()) { shareWin.show(); shareWin.focus(); return; }
  shareWin = new BrowserWindow({
    width: 520, height: 560, backgroundColor: "#14161a", autoHideMenuBar: true, title: "Share my TV tuner",
    webPreferences: { preload: join(__dirname, "share-preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  shareWin.loadFile(join(__dirname, "share.html"));
}
const fromShare = (e) => { if (!shareWin || shareWin.isDestroyed() || e.sender !== shareWin.webContents || !e.senderFrame?.url.startsWith("file://")) throw new Error("forbidden"); };
ipcMain.handle("share:get", (e) => { fromShare(e); return shareView(); });
ipcMain.handle("share:find", async (e) => { fromShare(e); return discoverHdhr().catch(() => []); });
ipcMain.handle("share:start", (e, cfg) => {
  fromShare(e);
  const old = loadShare(), key = String(cfg.key || "") || openKey(old);
  const server = String(cfg.server || "").trim().replace(/\/+$/, ""), hdhr = String(cfg.hdhr || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/\s]+$/i.test(server)) return { ...shareView(), error: "Enter the server address like http://192.168.1.10:8080" };
  if (/^http:/i.test(server) && !/^http:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[^./]+(\.local)?(:\d+)?$)/i.test(server)) return { ...shareView(), error: "Use https:// for a server outside your home network (the sharing key would travel unencrypted)" };
  if (hdhr && !/^http:\/\/\d{1,3}(\.\d{1,3}){3}$/.test(hdhr)) return { ...shareView(), error: "Enter the tuner address like http://192.168.1.50 (or press Find)" };
  if (!hdhr && !(old.folders || []).length) return { ...shareView(), error: "Add a tuner address or at least one folder to share." };
  if (!key) return { ...shareView(), error: "Enter the sharing key from the server admin." };
  let sealed; try { sealed = sealKey(key); } catch { return { ...shareView(), error: "This PC has no secure storage for the sharing key, so sharing is turned off." }; }
  const c = { server, hdhr, folders: old.folders || [], encoder: ["libx264", "h264_nvenc", "h264_qsv", "h264_amf"].includes(cfg.encoder) ? cfg.encoder : "libx264", enabled: true, ...sealed };
  saveShare(c); runAgent(c);
  return shareView();
});
// Folders are picked here in the main process (native dialog), never named by the page, and shared read-only under a plain name.
ipcMain.handle("share:addFolder", async (e) => {
  fromShare(e);
  const r = await dialog.showOpenDialog(shareWin, { properties: ["openDirectory"], title: "Folder to share (read-only)" });
  if (r.canceled || !r.filePaths[0]) return shareView();
  const c = loadShare(), folders = c.folders || [], dir = r.filePaths[0];
  const base = (basename(dir).replace(/[^\w .()-]/g, "").trim() || "Folder").slice(0, 50);
  let name = base, n = 2; while (folders.some((f) => f.name.toLowerCase() === name.toLowerCase())) name = `${base} ${n++}`;
  if (!folders.some((f) => f.dir === dir)) folders.push({ name, dir });
  saveShare({ ...c, folders }); if (agent) runAgent({ ...c, folders });
  return shareView();
});
ipcMain.handle("share:removeFolder", (e, name) => {
  fromShare(e);
  const c = loadShare(), folders = (c.folders || []).filter((f) => f.name !== name);
  saveShare({ ...c, folders }); if (agent) runAgent({ ...c, folders });
  return shareView();
});
ipcMain.handle("share:installFfmpeg", async (e) => {
  fromShare(e);
  const a = await dialog.showMessageBox(shareWin, { type: "question", message: "Install ffmpeg with Windows Package Manager (winget)?", detail: "Needed to shrink the video before it is sent. This runs: winget install Gyan.FFmpeg", buttons: ["Install", "Cancel"], cancelId: 1 });
  if (a.response !== 0) return shareView();
  await new Promise((ok) => require("node:child_process").execFile("winget", ["install", "-e", "--id", "Gyan.FFmpeg", "--accept-source-agreements", "--accept-package-agreements"], { windowsHide: true, timeout: 600000 }, (err) => ok(err)));
  return shareView();
});
ipcMain.handle("share:stop", (e) => { fromShare(e); stopAgent(); const c = loadShare(); saveShare({ ...c, enabled: false }); return shareView(); });

if (!app.requestSingleInstanceLock()) app.quit();
else {
  // `--upload` (e.g. a desktop shortcut) goes straight to the Add-to-library window, in a running instance or a fresh one.
  app.on("second-instance", (_e, argv) => { if (argv.includes("--upload")) openUpload(); else { win?.show(); win?.focus(); } });
  app.whenReady().then(() => { createWindow(); createTray(); startDiscWatch(); { const c = loadShare(); if (c.enabled && openKey(c)) runAgent(c); } setTimeout(() => checkUpdate(false), 15000); if (process.argv.includes("--upload")) openUpload(); });
  app.on("before-quit", () => { quitting = true; });
}
