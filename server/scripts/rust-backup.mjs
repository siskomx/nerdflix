import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = await mkdtemp(join(tmpdir(), "nerdflix-backup-check-"));
const data = join(root, "data");
const backups = join(data, "backups");
const media = join(root, "media");
const offsite = join(root, "offsite");
const parked = join(root, "offsite-parked");
const executable = process.env.NERDFLIX_RUST_BIN ?? fileURLToPath(new URL(
  "../../server-rust/target/debug/nerdflix-server" + (process.platform === "win32" ? ".exe" : ""),
  import.meta.url,
));
const uploads = [];
let beats = 0;
let holdUpload;
const sink = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/heartbeat") {
    beats++;
    response.writeHead(204).end();
  } else if (request.method === "PUT" && request.url.startsWith("/snapshots/")) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const upload = { url: request.url, headers: request.headers, body: Buffer.concat(chunks) };
    uploads.push(upload);
    if (holdUpload) {
      holdUpload({ upload, response, closed: once(response, "close") });
      holdUpload = null;
      return;
    }
    response.writeHead(uploads.length === 1 ? 503 : 201).end();
  } else {
    response.writeHead(404).end();
  }
});
let child;

async function launch(sinkPort, dir = root) {
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|comspec)$/i.test(key),
  ));
  child = spawn(executable, [], {
    env: { ...system, ADMIN_TOKEN: "disposable-backup-admin", DB_PATH: join(dir, "library.db"),
      DATA_DIR: join(dir, "data"), MEDIA_ROOT: media, HLS_DIR: join(dir, "hls"), REMOTES_DIR: join(dir, "remotes"), BIND: "127.0.0.1", PORT: "0",
      WEB_DIR: fileURLToPath(new URL("../../web", import.meta.url)), HW_ENCODER: "off",
      BACKUP_COPY_DIR: join(dir, "offsite"),
      BACKUP_PUT_URL: "http://fixture:backup@127.0.0.1:" + sinkPort + "/snapshots",
      HEARTBEAT_URL: "http://127.0.0.1:" + sinkPort + "/heartbeat" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const active = child;
  active.stderr.resume();
  const started = new Promise((resolve, reject) => {
    const lines = createInterface({ input: active.stdout });
    const timer = setTimeout(() => reject(new Error("Backup fixture server did not start")), 15000);
    lines.on("line", line => {
      const address = /^Nerdflix listening on (.+)$/.exec(line)?.[1];
      if (address) {
        clearTimeout(timer);
        resolve("http://" + address);
      }
    });
    active.once("error", reject);
    active.once("close", () => {
      clearTimeout(timer);
      lines.close();
      reject(new Error("Backup fixture server exited"));
    });
  });
  return started;
}

async function stop({ graceful = false } = {}) {
  if (!child) return;
  const active = child;
  child = undefined;
  if (graceful) assert.ok(active.pid && active.exitCode === null && active.signalCode === null, "server exited before the shutdown signal");
  if (active.pid && active.exitCode === null && active.signalCode === null) {
    const closed = once(active, "close", { signal: AbortSignal.timeout(10000) });
    active.kill("SIGTERM");
    try {
      const [code, signal] = await closed;
      if (graceful && process.platform !== "win32") assert.deepEqual([code, signal], [0, null]);
    } catch (error) {
      if (active.exitCode === null && active.signalCode === null) {
        const killed = once(active, "close");
        active.kill("SIGKILL");
        await killed;
      }
      throw error;
    }
  }
}

async function api(base, path, body) {
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET", signal: AbortSignal.timeout(5000),
    headers: { authorization: "Bearer disposable-backup-admin", ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
  assert.equal(response.status, 200, path);
  return response.json();
}

async function waitForBackup(base, expected) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const { backup } = await api(base, "/api/storage");
    if (expected.test(backup ?? "")) return;
    await delay(125);
  }
  assert.fail("Backup status did not match " + expected);
}

async function checkInterruptedUpload(port) {
  await stop();
  const dir = join(root, "interrupted");
  await mkdir(dir);
  const snapshots = join(dir, "data", "backups");
  const observed = new Promise(resolve => { holdUpload = resolve; });
  let base = await launch(port, dir);
  const { upload, response, closed } = await Promise.race([
    observed, delay(10000, undefined, { ref: false }).then(() => assert.fail("No interrupted PUT reached the receiver")),
  ]);
  assert.equal((await api(base, "/api/storage")).backup, null, "an unacknowledged upload cannot be recorded as successful");
  const name = basename(upload.url);
  assert.deepEqual(await readFile(join(snapshots, name)), upload.body);
  await api(base, "/api/profiles", { name: "Created during upload" });
  const agent = await api(base, "/api/agents", { name: "Backup shutdown fixture" });
  const agentHeaders = { authorization: "Bearer " + agent.token };
  let pollFinished = false;
  const poll = fetch(base + "/api/v1/agent/poll", {
    headers: agentHeaders, signal: AbortSignal.timeout(22000),
  }).then(response => response.status, error => error).finally(() => { pollFinished = true; });
  for (let attempt = 0; ; attempt++) {
    if ((await api(base, "/api/agents")).some(item => item.id === agent.id && item.online)) break;
    assert.ok(attempt < 59 && !pollFinished, "the agent must enter its long poll");
    await delay(50);
  }
  assert.equal(pollFinished, false, "the agent poll must overlap the unacknowledged PUT");
  assert.equal(response.destroyed, false, "the backup receiver must still be holding its response");
  const start = performance.now();
  await stop({ graceful: true });
  await Promise.race([
    closed, delay(5000, undefined, { ref: false }).then(() => assert.fail("PUT stayed open after shutdown")),
  ]);
  const stoppedIn = Math.round(performance.now() - start);
  const pollResult = await poll;
  if (process.platform !== "win32") assert.equal(pollResult, 204, "graceful shutdown ends the concurrent idle agent poll");
  assert.equal(response.writableEnded, false);
  assert.deepEqual(await readFile(join(snapshots, name)), upload.body);

  const previousUploads = uploads.length;
  base = await launch(port, dir);
  await waitForBackup(base, /^ok .* \+ offsite dir,put$/);
  assert.equal(uploads.length, previousUploads + 1);
  const retry = uploads.at(-1);
  const retryName = basename(retry.url);
  const sameDay = retryName === name;
  if (sameDay) assert.deepEqual(retry.body, upload.body);
  else assert.equal(retryName, "library-" + new Date().toISOString().slice(0, 10) + ".db");
  assert.deepEqual(await readFile(join(dir, "offsite", retryName)), retry.body);
  assert.deepEqual(await readFile(join(snapshots, retryName)), retry.body);
  assert.ok((await api(base, "/api/profiles")).some(profile => profile.name === "Created during upload"));
  assert.ok((await api(base, "/api/agents")).some(item => item.id === agent.id && !item.online));
  const agentProbe = await fetch(base + "/api/agent/poll", {
    method: "HEAD", headers: agentHeaders, signal: AbortSignal.timeout(5000),
  });
  assert.equal(agentProbe.status, 204, "the saved agent credential must work after restart");
  const restored = new DatabaseSync(join(snapshots, retryName), { readOnly: true });
  try {
    assert.equal(restored.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(restored.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(restored.prepare("SELECT COUNT(*) AS count FROM profiles WHERE name = ?").get("Created during upload").count, Number(!sameDay));
  } finally { restored.close(); }
  const stopType = process.platform === "win32" ? "process termination" : "graceful shutdown";
  console.log("Offsite PUT disconnected during " + stopType + " in " + stoppedIn + " ms and delivered " + (sameDay ? "identical snapshot bytes" : "the next daily snapshot") + " after restart");
  if (process.platform !== "win32") console.log("The overlapping agent poll returned 204 and its original credential worked after restart");
}

try {
  await mkdir(media, { recursive: true });
  await mkdir(backups, { recursive: true });
  const past = Array.from({ length: 8 }, (_, i) => "library-2000-01-0" + (i + 1) + ".db");
  await Promise.all(past.map(name => writeFile(join(backups, name), "historical fixture")));
  await writeFile(join(backups, "unrelated.txt"), "keep");
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  const port = sink.address().port;

  let base = await launch(port);
  await waitForBackup(base, /^FAILED .*HTTP 503; copied offsite dir$/);
  assert.equal(uploads.length, 1);
  const first = uploads[0];
  assert.match(first.url, /^\/snapshots\/library-\d{4}-\d{2}-\d{2}\.db$/);
  const name = basename(first.url);
  assert.deepEqual((await readdir(backups)).sort(), [...past.slice(2), name, "unrelated.txt"].sort());
  assert.deepEqual(await readFile(join(backups, name)), first.body);
  assert.deepEqual(await readFile(join(offsite, name)), first.body);
  await api(base, "/api/profiles", { name: "After first snapshot" });
  await stop();

  await rename(offsite, parked);
  await writeFile(offsite, "Path is occupied");
  base = await launch(port);
  await waitForBackup(base, /^FAILED .*dir: .*; copied offsite put$/);
  assert.equal(uploads.length, 2);
  for (let attempt = 0; beats < 2 && attempt < 40; attempt++) await delay(25);
  assert.equal(beats, 2);
  const retry = uploads[1];
  for (const upload of uploads) {
    assert.match(upload.url, /^\/snapshots\/library-\d{4}-\d{2}-\d{2}\.db$/);
    assert.equal(upload.headers["content-type"], "application/octet-stream");
    assert.equal(upload.headers["content-length"], String(upload.body.length));
    assert.equal(upload.headers.authorization, "Basic " + Buffer.from("fixture:backup").toString("base64"));
  }
  const rolledOver = retry.url !== first.url;
  if (rolledOver) {
    // A run crossing UTC midnight verifies the next daily snapshot instead.
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(retry.url, "/snapshots/library-" + today + ".db");
    assert.deepEqual((await readdir(backups)).sort(), [...past.slice(3), name, basename(retry.url), "unrelated.txt"].sort());
  } else {
    assert.deepEqual(retry.body, first.body);
  }
  assert.deepEqual(await readFile(join(backups, basename(retry.url))), retry.body);
  assert.ok((await api(base, "/api/profiles")).some(profile => profile.name === "After first snapshot"));
  const restored = join(root, "restore.db");
  await writeFile(restored, retry.body);
  const database = new DatabaseSync(restored, { readOnly: true });
  try {
    assert.equal(database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM profiles WHERE name = ?").get("After first snapshot").count, Number(rolledOver));
  } finally {
    database.close();
  }
  await stop();
  await rm(offsite);
  await rename(parked, offsite);
  base = await launch(port);
  await waitForBackup(base, /^ok .* \+ offsite dir,put$/);
  assert.equal(uploads.length, 3);
  const last = uploads[2];
  if (last.url === retry.url) assert.deepEqual(last.body, retry.body);
  assert.deepEqual(await readFile(join(offsite, basename(last.url))), last.body);
  assert.deepEqual(await readFile(join(backups, basename(last.url))), last.body);
  const recovery = rolledOver ? "fresh daily snapshot after UTC rollover" : "restart retry of identical bytes";
  console.log("Backup fixture passed: heartbeat, rotation, independent folder and PUT failures, " + recovery + ", and SQLite restore checks");
  await checkInterruptedUpload(port);
} finally {
  await stop();
  sink.closeAllConnections();
  if (sink.listening) await new Promise(resolve => sink.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
