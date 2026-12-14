import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

assert.equal(process.env.USERNAME, "WDAGUtilityAccount", "run the OS power check inside Windows Sandbox");
assert.ok(process.env.NERDFLIX_TAURI_BIN, "set the installed preview executable");
assert.ok(process.env.NERDFLIX_FIXTURE_POWER_RESULT, "set the disposable results path");
const exec = promisify(execFile);
const reason = "Nerdflix playback";
const sharingReason = "Nerdflix tuner and folder sharing";
let profile = await mkdtemp(join(tmpdir(), "nf-power-"));
const media = makeTone();
let command = "";
let state;
let sharePolls = 0;
const page = `<!doctype html>
<meta charset="utf-8">
<title>Nerdflix playback power fixture</title>
<button id="play">Play test audio</button>
<audio controls loop preload="auto" src="/tone.wav"></audio>
<script>
const audio = document.querySelector("audio");
let failure = "";
let current = "";
const play = () => audio.play().then(() => { failure = ""; }, error => { failure = error.name; });
document.querySelector("#play").addEventListener("click", play);
addEventListener("load", async () => {
  for (;;) {
    try {
      const next = await (await fetch("/command")).text();
      if (next !== current) {
        current = next;
        if (next === "play") await play();
        if (next === "pause") audio.pause();
        if (next === "mute") audio.muted = true;
        if (next === "unmute") audio.muted = false;
      }
      await fetch("/state", { method: "POST", body: JSON.stringify({
        paused: audio.paused, muted: audio.muted, seconds: audio.currentTime,
        readyState: audio.readyState, error: audio.error?.code ?? 0, failure,
      }) });
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
});
</script>`;

const fixture = createServer(async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  switch (request.url) {
    case "/api/health":
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      break;
    case "/api/endpoints":
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ lan: origin, direct: null }));
      break;
    case "/api/agent/poll":
      if (request.headers.authorization !== "Bearer fixture-power-share") {
        response.writeHead(401).end();
      } else {
        sharePolls++;
        await delay(150);
        response.writeHead(204).end();
      }
      break;
    case "/":
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
      break;
    case "/tone.wav":
      sendTone(request, response);
      break;
    case "/command":
      response.writeHead(200, { "Content-Type": "text/plain" }).end(command);
      break;
    case "/state": {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      if (raw.length < 512) {
        try { state = JSON.parse(raw); } catch {}
      }
      response.writeHead(204).end();
      break;
    }
    default:
      response.writeHead(404).end();
  }
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
const origin = "http://127.0.0.1:" + fixture.address().port;
let app;
const results = { playback: false, sharing: false };
try {
  await runPlayback().then(() => { results.playback = true; }).catch(error => {
    console.error(error.message, "Latest media state", JSON.stringify(state ?? null));
    process.exitCode = 1;
  }).finally(closeApp);
  await runSharing().then(() => { results.sharing = true; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
} finally {
  await closeApp();
  await new Promise(resolve => {
    fixture.close(resolve);
    fixture.closeAllConnections();
  });
}
await writeFile(process.env.NERDFLIX_FIXTURE_POWER_RESULT, JSON.stringify(results));

function launch(args = []) {
  app = spawn(process.env.NERDFLIX_TAURI_BIN, args, {
    env: {
      ...process.env, NERDFLIX_DESKTOP_PROFILE: profile, NERDFLIX_TEST_DISABLE_DISC_WATCH: "1",
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--autoplay-policy=no-user-gesture-required",
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  app.once("error", error => { console.error("Preview startup failed.", error); });
}

async function runPlayback() {
  await waitRequest(false, "before launch");
  await writeFile(join(profile, "servers.json"), JSON.stringify([origin]));
  launch();
  await waitState(value => value.readyState >= 2, "decoded standby audio", 60000);
  await waitRequest(false, "loaded without playback");
  command = "play";
  if (!(await eventually(() => state && !state.paused && state.seconds > 0.2, 8000))) {
    await invokeButton(app.pid, "Play test audio");
  }
  await waitState(value => !value.paused && value.seconds > 0.2, "playing unmuted audio");
  await waitRequest(true, "playing unmuted audio");

  command = "mute";
  await waitState(value => !value.paused && value.muted, "muted playing audio");
  await waitRequest(false, "muted HTML audio");
  command = "unmute";
  await waitState(value => !value.paused && !value.muted, "unmuted audio after mute");
  await waitRequest(true, "unmuted again");

  command = "pause";
  await waitState(value => value.paused, "paused audio");
  await waitRequest(false, "paused audio");
  command = "play";
  await waitState(value => !value.paused, "resumed audio");
  await waitRequest(true, "resumed audio");
  await closeApp();
  await waitRequest(false, "player closed");
}

async function runSharing() {
  await waitRequest(false, "before sharing", sharingReason);
  command = "";
  profile = await mkdtemp(join(tmpdir(), "nf-share-"));
  await writeFile(join(profile, "servers.json"), JSON.stringify([origin]));
  const settings = join(profile, "sharing.dpapi");
  await writeFile(join(profile, "share-fixture.json"), JSON.stringify({
    addresses: [origin], tuner: origin, folders: [], key: "fixture-power-share",
  }));
  const protect = `
    Add-Type -AssemblyName System.Security
    $profileDir = $env:NERDFLIX_FIXTURE_POWER_PROFILE
    $bytes = [IO.File]::ReadAllBytes((Join-Path $profileDir 'share-fixture.json'))
    $sealed = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
    [IO.File]::WriteAllBytes((Join-Path $profileDir 'sharing.dpapi'), $sealed)
  `;
  await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", protect], {
    windowsHide: true, timeout: 15000,
    env: { ...process.env, NERDFLIX_FIXTURE_POWER_PROFILE: profile },
  });
  launch(["--share"]);
  assert.ok(await eventually(() => sharePolls > 0, 30000), "the resumed sharing worker did not reach the disposable server");
  await waitRequest(true, "authenticated sharing poll", sharingReason);
  await invokeButton(app.pid, "Stop sharing");
  await waitRequest(false, "after Stop sharing", sharingReason);
  assert.ok(await eventually(async () => {
    try { await access(settings); } catch (error) {
      if (error.code === "ENOENT") return true;
      throw error;
    }
    return false;
  }, 5000), "Stop sharing did not clear the disposable protected settings");
  console.log("The Stop sharing control cleared the protected fixture settings.");
}

async function eventually(check, timeout) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return true;
    await delay(250);
  } while (Date.now() < end);
  return false;
}

async function waitState(condition, description, timeout = 12000) {
  assert.ok(await eventually(() => {
    assert.equal(app.exitCode, null, "the preview exited");
    if (state?.error) throw new Error("WebView2 media decode error " + state.error);
    return state && condition(state);
  }, timeout), "WebView2 did not reach " + description);
  console.log("WebView2 reached", description);
}

function systemRequests(output) {
  const lines = output.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === "SYSTEM:");
  assert.notEqual(start, -1, "Windows did not report the SYSTEM power-request section");
  const end = lines.findIndex((line, index) => index > start && /^[A-Z]+:\s*$/.test(line));
  return lines.slice(start + 1, end < 0 ? lines.length : end);
}

async function hasRequest(requestReason = reason) {
  const { stdout } = await exec("powercfg.exe", ["/requests"], { windowsHide: true, timeout: 5000 });
  return systemRequests(stdout).some(line => line.includes(requestReason));
}

async function waitRequest(present, description, requestReason = reason) {
  assert.ok(await eventually(async () => await hasRequest(requestReason) === present, 12000),
    "Windows power request was " + (present ? "absent during " : "present during ") + description);
  console.log("Windows power request", present ? "present" : "absent", "during", description);
}

async function closeApp() {
  if (!app?.pid || app.exitCode !== null || app.signalCode !== null) return;
  const closed = once(app, "exit");
  app.kill();
  await closed;
}

async function invokeButton(processId, label) {
  assert.ok(Number.isInteger(processId) && processId > 0, "the preview process did not start");
  assert.ok(["Play test audio", "Stop sharing"].includes(label));
  const command = `
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $a = [System.Windows.Automation.AutomationElement]
    $owned = [System.Windows.Automation.PropertyCondition]::new($a::ProcessIdProperty, ${processId})
    $label = [System.Windows.Automation.PropertyCondition]::new($a::NameProperty, '${label}')
    $kind = [System.Windows.Automation.PropertyCondition]::new($a::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    $match = [System.Windows.Automation.AndCondition]::new($label, $kind)
    $deadline = [DateTime]::UtcNow.AddSeconds(8)
    do {
      $roots = $a::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $owned)
      foreach ($window in $roots) {
        $button = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $match)
        if ($button -and $button.Current.IsEnabled) {
          $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
          exit 0
        }
      }
      Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'The owned preview did not expose the enabled ${label} control.'
  `;
  await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    windowsHide: true, timeout: 15000,
  });
}

function makeTone() {
  const rate = 44100;
  const samples = rate * 4;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index++) {
    wav.writeInt16LE(Math.round(1200 * Math.sin(2 * Math.PI * 440 * index / rate)), 44 + index * 2);
  }
  return wav;
}

function sendTone(request, response) {
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), media.length - 1) : media.length - 1;
  if (start > end) {
    response.writeHead(416, { "Content-Range": "bytes */" + media.length }).end();
    return;
  }
  response.writeHead(range ? 206 : 200, {
    "Content-Type": "audio/wav", "Content-Length": end - start + 1, "Accept-Ranges": "bytes",
    ...(range ? { "Content-Range": "bytes " + start + "-" + end + "/" + media.length } : {}),
  }).end(request.method === "HEAD" ? undefined : media.subarray(start, end + 1));
}
