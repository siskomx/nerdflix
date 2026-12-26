import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makePdfFixture } from "../server/scripts/pdf-fixture.mjs";
import { writePgsCue } from "../server/scripts/pgs-fixture.mjs";
import { checkLiveDvdSubtitlePage, checkPdfReaderPage, handleLanguageSetup } from "../server/scripts/rust-web.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const exe = process.env.NERDFLIX_TAURI_BIN || fileURLToPath(new URL("./target/release/nerdflix-desktop-preview.exe", import.meta.url));
const profile = await mkdtemp(join(tmpdir(), "nerdflix-tauri-smoke-"));
const clip = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=teal:s=160x90:r=24",
  "-f", "lavfi", "-i", "sine=frequency=440", "-t", "4", "-c:v", "libx264", "-c:a", "aac", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]);
let healthOnline = true;
let agentPolls = 0;
const fixture = createServer((req, res) => {
  if (req.url === "/api/health" && !healthOnline) {
    res.writeHead(503).end();
    return;
  }
  if (req.url === "/api/health" || req.url === "/api/endpoints") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url.endsWith("health") ? { ok: true } : { lan: origin, direct: null }));
  } else if (req.url === "/api/libraries") {
    const authorized = req.headers.authorization === "Bearer fixture-admin";
    res.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(authorized ? [{ id: 1, name: "Fixture library" }] : { error: "unauthorized" }));
  } else if (req.url === "/api/agent/poll") {
    const accepted = req.headers.authorization === "Bearer fixture-agent";
    if (accepted) agentPolls++;
    setTimeout(() => res.writeHead(accepted ? 204 : 401).end(), 100);
  } else if (req.url === "/clip.mp4") {
    const range = /^bytes=(\d+)-/.exec(req.headers.range ?? "");
    const offset = range ? Number(range[1]) : 0;
    res.writeHead(range ? 206 : 200, { "content-type": "video/mp4", "accept-ranges": "bytes",
      "content-length": clip.length - offset, ...(range ? { "content-range": "bytes " + offset + "-" + (clip.length - 1) + "/" + clip.length } : {}) });
    res.end(clip.subarray(offset));
  } else {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><title>Fixture player</title><video controls src="/clip.mp4"></video>' +
      '<button onclick="document.querySelector(\'video\').play()">Play fixture</button>' +
      '<button onclick="document.querySelector(\'video\').requestFullscreen()">Full screen</button>');
  }
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
const origin = "http://127.0.0.1:" + fixture.address().port;
let app, cdp;

let clearLaunchPolicy;
async function openApp(args = []) {
  const portReservation = createServer().listen(0, "127.0.0.1");
  await once(portReservation, "listening");
  const port = portReservation.address().port;
  await new Promise((resolve) => portReservation.close(resolve));
  const flags = "--remote-debugging-port=" + port + " --remote-debugging-address=127.0.0.1";
  // Elevated WebView2 hosts ignore environment overrides since runtime 150.
  // Scope the temporary setting to this executable on disposable GitHub runners.
  if (process.env.NERDFLIX_CI_WEBVIEW_POLICY === "github-hosted") {
    const key = String.raw`HKLM\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments`;
    const value = [key, "/v", "nerdflix-desktop-preview.exe"];
    execFileSync("reg.exe", ["add", ...value, "/t", "REG_SZ", "/d", flags, "/f"], { windowsHide: true });
    // Later windows sharing the setup profile must use identical browser arguments.
    clearLaunchPolicy = () => execFileSync("reg.exe", ["delete", ...value, "/f"], { windowsHide: true });
  }
  const launched = performance.now();
  app = spawn(exe, args, {
    env: { ...process.env, NERDFLIX_DESKTOP_PROFILE: profile, NERDFLIX_TEST_DISABLE_DISC_WATCH: "1",
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: flags },
    windowsHide: true, stdio: ["ignore", "inherit", "inherit"],
  });
  const endpoint = "http://127.0.0.1:" + port;
  while (performance.now() - launched < 45000) {
    const ready = await fetch(endpoint + "/json/version", { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
    if (ready) {
      cdp = await chromium.connectOverCDP(endpoint);
      return Math.round(performance.now() - launched);
    }
    assert.equal(app.exitCode, null, "desktop app exited before WebView2 connected");
    await delay(100);
  }
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-Command",
    `Get-Process | Where-Object { $_.Id -eq ${app.pid} -or $_.ProcessName -eq 'msedgewebview2' } | Select-Object Id,ProcessName,MainWindowTitle`
  ], { windowsHide: true, timeout: 10000 });
  assert.fail("WebView2 debugging endpoint did not open\n" + stdout);
}

async function pageAt(match) {
  for (let attempts = 0; attempts < 150; attempts++) {
    const page = cdp.contexts().flatMap((context) => context.pages()).find((page) => match(page.url()));
    if (page) return page;
    await delay(100);
  }
  const setup = cdp.contexts().flatMap(context => context.pages()).find(page => page.url().includes("tauri.localhost"));
  const detail = await setup?.getByRole("status").first().textContent({ timeout: 1000 }).catch(() => "");
  assert.fail("Expected WebView2 window did not open. Setup status: " + (detail || "unknown"));
}

async function verifyPopupDenied(page) {
  const popup = page.waitForEvent("popup", { timeout: 1000 });
  const denied = assert.rejects(popup, { name: "TimeoutError" });
  await page.evaluate(() => { window.open("about:blank", "_blank"); });
  await denied;
}

async function verifyLocalWindowNavigation(page) {
  const bundled = page.url();
  const title = await page.title();
  await assert.rejects(page.goto(origin + "/local-window-navigation", { timeout: 5000 }), /ERR_ABORTED/);
  assert.equal(page.url(), bundled, "the local window must stay on its bundled page");
  assert.equal(await page.title(), title, "the bundled document must remain loaded");
  await verifyPopupDenied(page);
}

async function closeApp() {
  await cdp?.close().catch(() => {});
  cdp = undefined;
  if (app?.pid && app.exitCode === null && app.signalCode === null) {
    const closed = once(app, "close");
    app.kill();
    await closed;
  }
  app = undefined;
  clearLaunchPolicy?.();
  clearLaunchPolicy = undefined;
}

async function verifySharingResume(sharing) {
  const saved = join(profile, "sharing.dpapi");
  const settings = join(profile, "servers.json");
  await sharing.getByLabel("Resume sharing when Nerdflix opens").check();
  await sharing.getByLabel("Sharing key").fill("fixture-agent");
  await sharing.getByRole("button", { name: "Start sharing" }).click();
  await sharing.getByRole("status").getByText("Sharing agent connected.").waitFor();
  assert.ok(!(await readFile(saved)).includes(Buffer.from("fixture-agent")));
  const view = await sharing.evaluate(() => window.__TAURI__.core.invoke("share_status"));
  assert.equal(view.resume, true);
  assert.ok(!JSON.stringify(view).includes("fixture-agent"));

  await closeApp();
  const beforeResume = agentPolls;
  let otherPolls = 0;
  const other = createServer((req, res) => {
    if (req.url === "/api/agent/poll") otherPolls++;
    if (req.url === "/api/health") res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    else res.writeHead(200, { "content-type": "text/html" }).end("<title>Other server fixture</title>");
  });
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  const otherOrigin = "http://127.0.0.1:" + other.address().port;
  try {
    await writeFile(settings, JSON.stringify([otherOrigin]));
    await openApp(["--share"]);
    await pageAt(url => url.startsWith(otherOrigin + "/"));
    const resumed = await pageAt(url => url.endsWith("/sharing.html"));
    await resumed.getByRole("status").getByText("Sharing agent connected.").waitFor();
    await resumed.getByText("Sharing server " + origin, { exact: true }).waitFor();
    assert.equal(await resumed.getByLabel("HDHomeRun address (optional)").inputValue(), origin);
    assert.ok(agentPolls > beforeResume);
    assert.equal(otherPolls, 0);

    await resumed.getByRole("button", { name: "Stop sharing" }).click();
    await resumed.getByRole("status").getByText("Sharing stopped.").waitFor();
    await assert.rejects(readFile(saved), { code: "ENOENT" });
    await closeApp();
    const afterStop = agentPolls;
    await openApp(["--share"]);
    await pageAt(url => url.startsWith(otherOrigin + "/"));
    const idle = await pageAt(url => url.endsWith("/sharing.html"));
    await idle.getByLabel("Resume sharing when Nerdflix opens").waitFor();
    assert.equal(await idle.getByLabel("Resume sharing when Nerdflix opens").isChecked(), false);
    await closeApp();
    assert.equal(agentPolls, afterStop);
    assert.equal(otherPolls, 0);

    await writeFile(saved, "disposable corrupt profile fixture");
    await openApp(["--share"]);
    const recovery = await pageAt(url => url.endsWith("/sharing.html"));
    await recovery.getByRole("status").getByText("Windows could not protect or open the sharing settings.").waitFor();
    assert.equal(agentPolls, afterStop);
    assert.equal(otherPolls, 0);
    await recovery.getByRole("button", { name: "Stop sharing" }).click();
    await recovery.getByRole("status").getByText("Sharing stopped.").waitFor();
    await assert.rejects(readFile(saved), { code: "ENOENT" });
    console.log("Protected sharing resumed to its original server, then stopped and cleared after opt-out. A corrupt profile was recoverable.");
  } finally {
    await closeApp();
    other.closeAllConnections();
    await new Promise(resolve => other.close(resolve));
    await writeFile(settings, JSON.stringify([origin]));
  }
}

async function verifyConnectionRecovery() {
  const initial = createServer((req, res) => {
    if (req.url === "/api/health" || req.url === "/api/endpoints") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url.endsWith("health") ? { ok: true } : { lan: origin }));
    } else {
      const missing = req.url === "/missing-fixture";
      res.writeHead(missing ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
      res.end(missing ? "<title>Fixture 404</title>" : "<title>Initial server fixture</title>");
    }
  });
  initial.listen(0, "127.0.0.1");
  await once(initial, "listening");
  const primary = "http://127.0.0.1:" + initial.address().port;
  const stopInitial = async () => {
    if (!initial.listening) return;
    initial.closeAllConnections();
    await new Promise(resolve => initial.close(resolve));
  };
  const savedAddresses = join(profile, "servers.json");
  const expectSaved = async (expected) => {
    const wanted = JSON.stringify(expected);
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await readFile(savedAddresses, "utf8") === wanted) return;
      await delay(100);
    }
    assert.deepEqual(JSON.parse(await readFile(savedAddresses, "utf8")), expected);
  };
  try {
    await writeFile(savedAddresses, JSON.stringify([primary]));
    await openApp();
    const player = await pageAt(url => url.startsWith(primary + "/"));
    await player.waitForFunction(() => document.title === "Initial server fixture");
    await expectSaved([primary, origin]);
    const missing = await player.goto(primary + "/missing-fixture");
    assert.equal(missing?.status(), 404);
    await player.waitForFunction(() => document.title === "Fixture 404");
    await stopInitial();
    await player.goto(primary + "/after-disconnect", { timeout: 10000 }).catch(() => {});
    const fallback = await pageAt(url => url.startsWith(origin + "/"));
    await fallback.waitForFunction(() => document.title === "Fixture player");
    await expectSaved([origin, primary]);

    await closeApp();
    healthOnline = false;
    await openApp();
    const setup = await pageAt(url => url.includes("tauri.localhost"));
    await setup.getByRole("status").getByText("The server could not be reached.", { exact: false }).waitFor();
    healthOnline = true;
    const recovered = await pageAt(url => url.startsWith(origin + "/"));
    await recovered.waitForFunction(() => document.title === "Fixture player");
    console.log("The player recovered from a lost server and retried successfully after an offline launch");
  } finally {
    healthOnline = true;
    await closeApp();
    await stopInitial();
  }
}

// Keep codec labels out of filenames so the scanner sees three distinct movie titles.
const codecFixtures = [
  { title: "Fixture Meadow", file: "Fixture.Meadow.2025.mp4", video: "libx264", audio: "aac", mode: "direct" },
  { title: "Fixture River", file: "Fixture.River.2025.webm", video: "libvpx-vp9", audio: "libopus", mode: "direct" },
  { title: "Fixture Summit", file: "Fixture.Summit.2025.mkv", video: "mpeg2video", audio: "ac3", mode: "hls" },
];

async function verifyPlaybackCodecs(player) {
  const movies = await player.evaluate(async () => {
    const token = localStorage.getItem("hmp_token");
    const response = await fetch("/api/movies", { headers: { authorization: "Bearer " + token } });
    if (!response.ok) throw new Error("Could not read the paired movie fixture");
    return (await response.json()).items;
  });
  for (const fixture of codecFixtures) {
    const movie = movies.find((item) => item.title === fixture.title);
    assert.ok(movie, fixture.title + " missing from " + movies.map((item) => item.title).join(", "));
    await player.goto(new URL("/#/title/" + movie.id, player.url()).href);
    // The app keeps the previous title on screen, with its own Play button, until this one loads.
    await player.getByRole("heading", { name: fixture.title }).waitFor();
    const endpoint = "/api/media/" + movie.id + "/playback";
    const offer = player.waitForResponse(response =>
      new URL(response.url()).pathname === endpoint && response.request().method() === "POST");
    await player.getByRole("button", { name: "Play", exact: true }).first().click();
    const playback = await offer;
    assert.equal(playback.status(), 200, fixture.title);
    const manifest = await playback.json();
    assert.equal(manifest.mode, fixture.mode, fixture.title);
    await player.waitForFunction(() => {
      const video = document.querySelector("video");
      return video?.videoWidth === 160 && video.videoHeight === 90 &&
        !video.paused && video.currentTime > 0.25 &&
        video.getVideoPlaybackQuality().totalVideoFrames > 0 && video.webkitAudioDecodedByteCount > 0;
    }, undefined, { timeout: 25_000 });
    const stopped = manifest.sid && player.waitForResponse(response =>
      new URL(response.url()).pathname === "/api/hls/" + manifest.sid && response.request().method() === "DELETE");
    await player.getByRole("button", { name: "Close", exact: true }).click();
    if (stopped) assert.equal((await stopped).status(), 200, fixture.title + " HLS cleanup");
    console.log(fixture.title + " decoded video and audio in WebView2 via " + fixture.mode);
  }
}

async function verifyLiveDvdSubtitles(player, base, adminWrite) {
  const cue = join(profile, "live-dvd.sup");
  const video = join(profile, "live-dvd.mkv");
  writePgsCue(cue, 5, 16);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=24:d=20",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=20", "-f", "sup", "-i", cue,
    "-map", "0:v:0", "-map", "1:a:0", "-map", "2:s:0", "-c:v", "libx264", "-threads", "1", "-c:a", "aac",
    "-c:s", "dvdsub", "-metadata:s:s:0", "language=jpn", video]);
  const bytes = await readFile(video);
  const channelName = "DVD subtitle fixture";
  const tuner = createServer((request, response) => {
    if (request.url === "/lineup.m3u") {
      response.writeHead(200, { "content-type": "audio/x-mpegurl" }).end(
        `#EXTM3U\n#EXTINF:-1,${channelName}\n${tunerOrigin}/live.mkv\n`);
    } else if (request.url === "/live.mkv") {
      response.writeHead(200, { "content-type": "video/x-matroska", "content-length": bytes.length }).end(bytes);
    } else response.writeHead(404).end();
  });
  tuner.listen(0, "127.0.0.1");
  await once(tuner, "listening");
  const tunerOrigin = "http://127.0.0.1:" + tuner.address().port;
  const loopbackOnly = route => route.request().url().startsWith(base + "/") ? route.continue() : route.abort();
  try {
    const source = await adminWrite("/api/live/sources", { name: channelName, type: "m3u", url: tunerOrigin + "/lineup.m3u" });
    assert.equal((await adminWrite(`/api/live/sources/${source.id}/refresh`, {})).channels, 1);
    await player.route("**/*", loopbackOnly);
    await checkLiveDvdSubtitlePage(player, base, channelName);
    console.log("WebView2 live TV displayed the active DVD subtitle track and switched it off");
  } finally {
    await player.unroute("**/*", loopbackOnly);
    tuner.closeAllConnections();
    await new Promise(resolve => tuner.close(resolve));
  }
}

async function verifyNativeUpload(base, admin, media, adminWrite) {
  const destination = join(media, "Native uploads");
  await mkdir(destination);
  const library = await adminWrite("/api/libraries", {
    name: "Native upload fixture", path: destination, categoryId: 1,
  });
  const filename = "Fixture Native Upload.mp4";
  const source = join(profile, filename);
  await writeFile(source, clip);
  const picker = fileURLToPath(new URL("./picker-fixture.ps1", import.meta.url));
  const drivePicker = async (file) => {
    const args = ["-NoProfile", "-NonInteractive", "-File", picker, "-ProcessId", String(app.pid)];
    if (file) args.push("-SelectedFile", file);
    try {
      await promisify(execFile)("powershell.exe", args, { windowsHide: true, timeout: 15000 });
    } catch (error) {
      const status = await upload.getByRole("status").textContent().catch(() => "");
      throw new Error("Native upload dialog was unavailable. Upload status was " + JSON.stringify(status), { cause: error });
    }
  };

  await closeApp();
  await openApp(["--upload"]);
  const upload = await pageAt(url => url.endsWith("/upload.html"));
  await upload.getByLabel("Library admin token").fill(admin);
  await upload.getByRole("button", { name: "Load libraries" }).click();
  const select = upload.getByLabel("Library", { exact: true });
  await select.selectOption(String(library.id));
  const choose = upload.getByRole("button", { name: "Choose files and upload" });
  await choose.click();
  await drivePicker();
  try {
    await upload.waitForFunction(() => document.querySelector("#status").textContent === "No files selected.", undefined, { timeout: 8000 });
  } catch (error) {
    const details = await upload.evaluate(() => ({
      status: document.querySelector("#status").textContent,
      libraryVisible: !document.querySelector("#destination").hidden,
      busy: document.querySelector("#upload").disabled,
    }));
    throw new Error("Canceling the native picker did not reset the upload window: " + JSON.stringify(details), { cause: error });
  }
  assert.equal(await select.inputValue(), String(library.id), "canceling the picker retains the selected library");
  assert.deepEqual(await readdir(destination), []);

  await choose.click();
  await drivePicker(source);
  await upload.getByRole("status").getByText("Uploaded 1 file(s) and ran a library scan.").waitFor();
  const uploaded = await readFile(join(destination, filename));
  assert.equal(createHash("sha256").update(uploaded).digest("hex"), createHash("sha256").update(clip).digest("hex"));
  const response = await fetch(base + "/api/movies", { headers: { authorization: "Bearer " + admin } });
  assert.equal(response.status, 200);
  assert.ok((await response.json()).items.some(item => item.title === "Fixture Native Upload"), "upload scan indexed the selected file");
  console.log("Native upload canceled the picker, kept the library and uploaded identical indexed bytes on retry");
}

async function verifyPairedProfile(binary) {
  const admin = randomUUID();
  const media = join(profile, "media");
  await mkdir(media);
  const pdfBytes = makePdfFixture();
  await writeFile(join(media, "WebView2 Reader.pdf"), pdfBytes);
  for (const { file, video, audio } of codecFixtures) {
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=24",
      "-f", "lavfi", "-i", "sine=frequency=440", "-t", "6", "-af", "volume=0.04",
      "-c:v", video, "-threads", "1", "-c:a", audio, join(media, file)]);
  }
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|comspec)$/i.test(key),
  ));
  const server = spawn(binary, [], {
    env: { ...system, ADMIN_TOKEN: admin, DB_PATH: join(profile, "paired.db"), DATA_DIR: join(profile, "data"),
      WEB_DIR: fileURLToPath(new URL("../web", import.meta.url)), MEDIA_ROOT: media,
      HLS_DIR: join(profile, "hls"), REMOTES_DIR: join(profile, "remotes"),
      PORT: "0", BIND: "127.0.0.1", HW_ENCODER: "off" },
    windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(server, "close");
  void closed.catch(() => {});
  const lines = createInterface({ input: server.stdout });
  try {
    const base = await Promise.race([
      (async () => {
        for await (const line of lines) {
          const match = /^Nerdflix listening on (.+)$/.exec(line);
          if (match) return "http://" + match[1];
        }
        throw new Error("Pairing fixture server exited before readiness");
      })(),
      delay(20000, undefined, { ref: false }).then(() => { throw new Error("Pairing fixture server timed out"); }),
    ]);
    async function adminWrite(path, body) {
      const response = await fetch(base + path, {
        method: "POST", signal: AbortSignal.timeout(5000),
        headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, path);
      return response.json();
    }
    await adminWrite("/api/scan", {});
    const readAdmin = async (path) => {
      const response = await fetch(base + path, {
        headers: { authorization: "Bearer " + admin }, signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200, path);
      return response.json();
    };
    const pdf = (await readAdmin("/api/books")).find(book => book.format === "pdf");
    assert.ok(pdf, "the scanned PDF must be visible");
    const { file } = await readAdmin("/api/books/" + pdf.id);
    const member = await adminWrite("/api/profiles", { name: "Migration fixture member" });
    await writeFile(join(profile, "servers.json"), JSON.stringify([base]));
    await openApp();
    let player = await pageAt((url) => url.startsWith(base + "/"));
    await handleLanguageSetup(player);
    const pairStarted = player.waitForResponse((response) =>
      response.url() === base + "/api/pair/start" && response.request().method() === "POST");
    await player.getByRole("button", { name: "Pair this device" }).click();
    const pair = await (await pairStarted).json();
    await adminWrite("/api/pair/approve", { code: pair.code, profileId: member.id });
    await player.getByRole("button", { name: "Pair this device" }).waitFor({ state: "hidden" });
    const account = (page) => page.evaluate(async () => {
      const token = localStorage.getItem("hmp_token");
      if (!token) return null;
      const response = await fetch("/api/me", { headers: { authorization: "Bearer " + token } });
      if (!response.ok) return null;
      const data = await response.json();
      return [data.profile, data.profileName];
    });
    assert.deepEqual(await account(player), [member.id, member.name]);
    await closeApp();
    await openApp();
    player = await pageAt((url) => url.startsWith(base + "/"));
    await handleLanguageSetup(player);
    assert.deepEqual(await account(player), [member.id, member.name]);
    await verifyPlaybackCodecs(player);
    await verifyLiveDvdSubtitles(player, base, adminWrite);
    await checkPdfReaderPage(player, base, pdf.id, file, pdfBytes);
    console.log("Packaged WebView2 renewed a rejected PDF link and opened the renewed document");
    if (process.env.NERDFLIX_TEST_NATIVE_UPLOAD === "1") {
      await verifyNativeUpload(base, admin, media, adminWrite);
    }
    await closeApp();
    console.log("A server-paired fixture profile survived a full WebView2 restart");
  } finally {
    lines.close();
    if (server.exitCode === null && server.signalCode === null && server.pid) server.kill();
    await closed;
  }
}

try {
  const startup = await openApp();
  const setup = await pageAt((url) => url.includes("tauri.localhost"));
  await setup.getByRole("button", { name: "Find local servers" }).waitFor();
  await verifyLocalWindowNavigation(setup);
  await setup.getByLabel("Server address").fill(origin);
  await setup.getByRole("button", { name: "Connect" }).click();
  let player = await pageAt((url) => url.startsWith(origin + "/"));
  assert.equal(await player.title(), "Fixture player");
  await player.goto(origin + "/within-server");
  assert.equal(player.url(), origin + "/within-server");
  await verifyPopupDenied(player);
  await player.getByRole("button", { name: "Play fixture" }).click();
  await player.waitForFunction(() => document.querySelector("video")?.currentTime > 0.1);
  await player.getByRole("button", { name: "Full screen" }).click();
  await player.waitForFunction(() => document.fullscreenElement?.tagName === "VIDEO");
  await player.evaluate(() => document.exitFullscreen());

  const showPrompt = async (value) => {
    const incoming = player.waitForEvent("dialog", { timeout: 5000 });
    const answer = player.evaluate(() => prompt("Fixture prompt", "default answer"));
    const dialog = await incoming;
    assert.equal(dialog.type(), "prompt");
    assert.equal(dialog.defaultValue(), "default answer");
    if (value === null) await dialog.dismiss();
    else await dialog.accept(value);
    assert.equal(await answer, value);
  };
  await showPrompt("fixture response");
  await showPrompt(null);


  assert.deepEqual(JSON.parse(await readFile(join(profile, "servers.json"), "utf8")), [origin]);
  const rejected = await player.evaluate(async () => {
    const invoke = window.__TAURI__?.core?.invoke;
    if (typeof invoke !== "function") return true;
    const results = await Promise.allSettled([
      invoke("connect", { address: location.origin }),
      invoke("upload_libraries", { token: "fixture-admin" }),
      invoke("upload_disc_sources"),
      invoke("find_servers"),
      invoke("helper_status"),
      invoke("install_helper", { helper: "mpv" }),
      invoke("share_find_tuners"),
      invoke("share_status"),
    ]);
    return results.every((result) => result.status === "rejected");
  });
  assert.equal(rejected, true, "the server window must not be able to invoke local commands");
  await player.evaluate(() => localStorage.setItem("fixture-session", "paired"));
  const satellite = spawn(exe, ["--upload"], { windowsHide: true, stdio: "ignore" });
  const forwarded = once(satellite, "exit");
  try {
    await pageAt((url) => url.endsWith("/upload.html"));
    assert.equal((await Promise.race([
      forwarded,
      delay(10000, undefined, { ref: false }).then(() => { throw new Error("Second instance did not exit"); }),
    ]))[0], 0);
    assert.equal(app.exitCode, null, "the original instance must stay open");
  } finally {
    if (satellite.exitCode === null && satellite.signalCode === null) satellite.kill();
  }
  await closeApp();
  const restarted = await openApp(["--upload", "--share"]);
  player = await pageAt((url) => url.startsWith(origin + "/"));
  assert.equal(await player.evaluate(() => localStorage.getItem("fixture-session")), "paired");
  const upload = await pageAt((url) => url.endsWith("/upload.html"));
  await verifyLocalWindowNavigation(upload);
  await upload.getByLabel("Library admin token").fill("wrong-token");
  await upload.getByRole("button", { name: "Load libraries" }).click();
  await upload.getByRole("status").getByText("unauthorized").waitFor();
  await upload.getByLabel("Library admin token").fill("fixture-admin");
  await upload.getByRole("button", { name: "Load libraries" }).click();
  await upload.getByRole("combobox").waitFor();
  assert.equal(await upload.getByLabel("Library", { exact: true }).locator("option").textContent(), "Fixture library");
  await upload.getByRole("button", { name: "Find optical discs" }).waitFor();
  await upload.locator("#helper-tools summary").click();
  await upload.getByRole("list", { name: "Media helpers" }).getByText("MakeMKV", { exact: false }).first().waitFor();
  assert.equal(await upload.getByRole("list", { name: "Media helpers" }).getByRole("listitem").count(), 5);
  await upload.locator("#helper-tools summary").click();
  const sharing = await pageAt((url) => url.endsWith("/sharing.html"));
  await verifyLocalWindowNavigation(sharing);
  await sharing.getByRole("button", { name: "Find HDHomeRun tuners" }).waitFor();
  await sharing.locator("#helper-tools summary").click();
  const sharingTools = sharing.getByRole("list", { name: "FFmpeg for tuner sharing" });
  await sharingTools.getByText("Transcode shared tuner streams", { exact: false }).waitFor();
  assert.equal(await sharingTools.getByRole("listitem").count(), 1);
  const forbiddenTool = await sharing.evaluate(async () => {
    try {
      await window.__TAURI__.core.invoke("install_helper", { helper: "makemkv" });
      return "";
    } catch (error) {
      return String(error);
    }
  });
  assert.match(forbiddenTool, /Only FFmpeg/);
  await sharing.locator("#helper-tools summary").click();
  await sharing.getByLabel("HDHomeRun address (optional)").fill(origin);
  await sharing.getByLabel("Sharing key").fill("fixture-agent");
  await sharing.getByRole("button", { name: "Start sharing" }).click();
  await sharing.getByRole("status").getByText("Sharing agent connected.").waitFor();
  await assert.rejects(readFile(join(profile, "sharing.dpapi")), { code: "ENOENT" });
  await sharing.getByRole("button", { name: "Stop sharing" }).click();
  await sharing.getByRole("status").getByText("Sharing stopped.").waitFor();
  console.log("WebView2 playback, fullscreen, setup, prompts, local navigation and popup isolation, command isolation, persistence, uploads and sharing passed. WebView2 ready (ms):", startup, restarted);
  await verifySharingResume(sharing);
  if (process.env.NERDFLIX_TEST_NATIVE_SHORTCUT === "1") {
    await closeApp();
    await openApp();
    player = await pageAt((url) => url.startsWith(origin + "/"));
    await player.bringToFront();
    await player.getByRole("button", { name: "Play fixture" }).focus();
    const window = "Nerdflix Desktop Preview";
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
      '$shell = New-Object -ComObject WScript.Shell',
      '$fixture = Get-Process -Id ' + app.pid,
      'if ($fixture.MainWindowTitle -ne "' + window + '" -or !$shell.AppActivate($fixture.Id)) { exit 1 }',
      'Start-Sleep -Milliseconds 150',
      '$shell.SendKeys("^u")',
    ].join("\n")], { timeout: 5000, windowsHide: true });
    await pageAt((url) => url.endsWith("/upload.html"));
    console.log("Control+U opened the native upload window");
  }
  await closeApp();
  await verifyConnectionRecovery();
  if (process.env.NERDFLIX_RUST_BIN) {
    await closeApp();
    await verifyPairedProfile(process.env.NERDFLIX_RUST_BIN);
  }
} finally {
  await closeApp();
  fixture.closeAllConnections();
  await new Promise((resolve) => fixture.close(resolve));
  await rm(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
}
