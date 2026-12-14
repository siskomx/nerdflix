// Rehearse planned stop and crash recovery during FFmpeg recording in a disposable container.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const image = process.env.NERDFLIX_TEST_IMAGE;
assert.ok(image, "NERDFLIX_TEST_IMAGE must identify the local Rust candidate");
const root = mkdtempSync(join(tmpdir(), "nerdflix-recording-stop-"));
const data = join(root, "data");
const media = join(root, "media");
const inputs = join(root, "inputs");
const recordings = join(media, "Recordings");
const token = randomUUID();
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 60000 }).trim();
const run = promisify(execFile);
let container, base;

async function until(check, description, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(250);
  }
  throw Error("Timed out waiting for " + description);
}
async function timedFetch(path, options = {}, ms = 5000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(base + path, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}
async function api(path, init = {}) {
  const response = await timedFetch(path, {
    ...init,
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  });
  assert.ok(response.ok, path + " returned " + response.status);
  return response.json();
}
const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body) });
const health = () => timedFetch("/api/health", {}, 1000).then(result => result.ok, () => false);
const folderFiles = () => existsSync(recordings) ? readdirSync(recordings) : [];
const isStaging = (name) => /^\.recording-.*\.part$/.test(name);
const upstream = "http://127.0.0.1:8199";
async function startProvider(limit) {
  docker("exec", "-d", container, "rclone", "serve", "webdav", "/fixture", "--addr", "127.0.0.1:8199", "--bwlimit", limit);
  await until(async () => {
    try {
      await run("docker", ["exec", container, "curl", "-fsSI", "--max-time", "2", upstream + "/feed.ts"]);
      return true;
    } catch {
      return false;
    }
  }, "loopback provider");
}
async function restart() {
  docker("start", container);
  base = "http://" + docker("port", container, "8080/tcp");
  await until(health, "server health after restart");
}
function verifyStopped(recording, scheduled) {
  const db = new DatabaseSync(join(data, "library.db"), { readOnly: true });
  try {
    const completed = db.prepare("SELECT status,error,file FROM recordings WHERE id=?").get(recording.id);
    assert.equal(completed.status, "done", "planned shutdown finalizes a recording with captured video");
    assert.equal(completed.error, null);
    assert.equal(folderFiles().some(isStaging), false, "shutdown removed the staging file");
    const stream = execFileSync("ffprobe", [
      "-v", "error", "-show_streams", "-select_streams", "v:0", "-of", "json", join(recordings, completed.file),
    ], { encoding: "utf8", timeout: 10000 });
    assert.ok(JSON.parse(stream).streams.length > 0, "finalized recording has a video stream");
    const decoded = execFileSync("ffmpeg", [
      "-v", "error", "-xerror", "-i", join(recordings, completed.file), "-map", "0:v:0", "-frames:v", "1", "-f", "framemd5", "-",
    ], { encoding: "utf8", timeout: 10000 });
    assert.match(decoded, /^0,.*,\s*[a-f0-9]{32}\r?$/m, "finalized recording decodes a frame");
    const indexed = db.prepare("SELECT count(*) AS n FROM media WHERE path=? AND missing=0").get("/media/Recordings/" + completed.file);
    assert.equal(indexed.n, 1);
    assert.equal(db.prepare("SELECT status FROM recordings WHERE id=?").get(scheduled.id).status, "scheduled");
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    return completed.file;
  } finally {
    db.close();
  }
}

try {
  for (const path of [data, media, inputs]) mkdirSync(path);
  // The host probes private recordings and removes the bind mounts after shutdown.
  // Match the Linux runner's identity without ever switching the image to root.
  const user = process.platform === "linux" && process.getuid() !== 0
    ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
  if (!user.length) {
    chmodSync(data, 0o777);
    chmodSync(media, 0o777);
  }
  execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25",
    "-t", "90", "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", "-g", "50", "-pix_fmt", "yuv420p",
    "-b:v", "1400k", "-minrate", "1400k", "-maxrate", "1400k", "-bufsize", "1400k", "-f", "mpegts", join(inputs, "feed.ts"),
  ], { timeout: 40000 });
  writeFileSync(join(inputs, "lineup.m3u"), "#EXTM3U\n#EXTINF:-1,Recording shutdown fixture\n" + upstream + "/feed.ts\n");
  container = docker("run", "-d", ...user, "--publish", "127.0.0.1::8080", "--env", "HW_ENCODER=off", "--env", "ADMIN_TOKEN=" + token,
    "--mount", "type=bind,source=" + data + ",target=/data",
    "--mount", "type=bind,source=" + media + ",target=/media",
    "--mount", "type=bind,source=" + inputs + ",target=/fixture,readonly", image);
  base = "http://" + docker("port", container, "8080/tcp");
  await until(health, "server health");
  await startProvider("256k");
  const source = await post("/api/live/sources", { type: "m3u", name: "Shutdown fixture", url: upstream + "/lineup.m3u" });
  assert.equal((await post("/api/live/sources/" + source.id + "/refresh", {})).channels, 1);
  const channels = await api("/api/live/channels");
  const channel = Array.isArray(channels) ? channels[0] : channels.channels[0];
  const now = Date.now();
  const scheduled = await post("/api/recordings", { channelId: channel.id, title: "Future fixture", start: now + 600000, stop: now + 660000 });
  const recording = await post("/api/recordings", { channelId: channel.id, title: "Active fixture", start: now - 1000, stop: now + 90000 });
  await until(() => folderFiles().some(name => isStaging(name) && statSync(join(recordings, name)).size > 0), "captured video", 50000);
  assert.equal((await api("/api/recordings")).recordings.find(item => item.id === recording.id).status, "recording");

  const start = performance.now();
  await run("docker", ["stop", "-t", "12", container], { timeout: 16000 });
  assert.equal(docker("inspect", "-f", "{{.State.ExitCode}}", container), "0", "planned stop finished within Docker's grace period");
  const file = verifyStopped(recording, scheduled);
  console.log("Recording finalized in " + Math.round(performance.now() - start) + " ms with clean SQLite and no staged files");

  await restart();
  const saved = (await api("/api/v1/recordings")).recordings;
  assert.equal(saved.find(item => item.id === recording.id).file, file);
  assert.equal(saved.find(item => item.id === recording.id).status, "done");
  assert.equal(saved.find(item => item.id === scheduled.id).status, "scheduled");
  console.log("Completed capture and future booking survived the restart");

  await startProvider("1b");
  const later = Date.now();
  const stalled = await post("/api/recordings", {
    channelId: channel.id, title: "Stalled fixture", start: later - 1000, stop: later + 90000,
  });
  await until(() => {
    const staged = folderFiles().find(isStaging);
    return staged && statSync(join(recordings, staged)).size === 0;
  }, "active recording without captured bytes");
  const stallStart = performance.now();
  await run("docker", ["stop", "-t", "12", container], { timeout: 16000 });
  assert.equal(docker("inspect", "-f", "{{.State.ExitCode}}", container), "0", "stalled capture did not delay exit");
  const db = new DatabaseSync(join(data, "library.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT status,error,file FROM recordings WHERE id=?").get(stalled.id);
    assert.equal(row.status, "failed");
    assert.equal(row.error, "the server stopped during the recording");
    assert.equal(folderFiles().filter(isStaging).length, 0, "stalled recording left no staging file");
    assert.ok(!existsSync(join(recordings, row.file)), "stalled recording published no output");
    assert.equal(db.prepare("SELECT status FROM recordings WHERE id=?").get(scheduled.id).status, "scheduled");
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally {
    db.close();
  }
  console.log("Stalled capture was reaped and recorded as failed in " + Math.round(performance.now() - stallStart) + " ms");

  await restart();
  await startProvider("256k");
  const crashStart = Date.now();
  const interrupted = await post("/api/recordings", {
    channelId: channel.id, title: "Crash fixture", start: crashStart - 1000, stop: crashStart + 90000,
  });
  const partial = await until(() => folderFiles().find(name => isStaging(name) && statSync(join(recordings, name)).size > 0),
    "captured video before forced stop", 50000);
  const foreignName = ".recording-" + "a".repeat(32) + ".part";
  const foreign = join(recordings, foreignName);
  assert.notEqual(partial, foreignName);
  writeFileSync(foreign, "Untracked fixture bytes");
  docker("kill", "--signal", "KILL", container);
  assert.equal(docker("inspect", "-f", "{{.State.ExitCode}}", container), "137", "graceful shutdown was bypassed");
  assert.ok(existsSync(join(recordings, partial)), "the crash left a real partial file");
  const journal = new DatabaseSync(join(data, "library.db"), { readOnly: true });
  try {
    assert.deepEqual(journal.prepare("SELECT name FROM recording_staging").all().map(row => row.name), [partial]);
  } finally {
    journal.close();
  }

  await restart();
  const recovered = await until(async () => {
    const { recordings: rows } = await api("/api/recordings");
    return rows.find(item => item.id === interrupted.id && item.status === "failed");
  }, "startup recording repair");
  assert.equal(recovered.error, "the server stopped during the recording");
  await until(() => {
    if (existsSync(join(recordings, partial))) return false;
    const registry = new DatabaseSync(join(data, "library.db"), { readOnly: true });
    try {
      return registry.prepare("SELECT 1 FROM recording_staging WHERE name=?").get(partial) === undefined;
    } finally {
      registry.close();
    }
  }, "removal of the interrupted capture's staging file and registry entry", 12000);
  assert.equal(readFileSync(foreign, "utf8"), "Untracked fixture bytes");
  assert.ok(existsSync(join(recordings, file)), "startup preserves the previous finalized capture");
  assert.equal((await api("/api/recordings")).recordings.find(item => item.id === scheduled.id).status, "scheduled");
  const repaired = new DatabaseSync(join(data, "library.db"), { readOnly: true });
  try {
    assert.deepEqual(repaired.prepare("SELECT name FROM recording_staging").all(), []);
    assert.equal(repaired.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(repaired.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    repaired.close();
  }
  console.log("Crash recovery cleaned its own staging file and preserved untracked bytes, finalized capture and future booking");
} finally {
  try { if (container) docker("rm", "-f", container); }
  finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
}
