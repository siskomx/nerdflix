import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const suffix = process.platform === "win32" ? ".exe" : "";
const binary = process.env.NERDFLIX_RUST_BIN || join(repo, "server-rust/target/debug/nerdflix-server" + suffix);
const native = process.env.NERDFLIX_AGENT_BIN || join(repo, "desktop-native/target/debug/nerdflix-agent" + suffix);
const work = await mkdtemp(join(tmpdir(), "nerdflix-desktop-check-"));
const media = join(work, "media");
const movies = join(media, "Movies");
const dbPath = join(work, "fixture.db");
const auth = randomUUID();
const systemEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|pathext|systemroot|windir|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|comspec)$/i.test(key),
));
const children = new Set();
let tuner;

function start(exe, args, env) {
  const child = spawn(exe, args, { env: { ...systemEnv, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  const process = { child, done };
  children.add(process);
  void done.catch(() => {});
  return process;
}

async function stop(process) {
  if (process.child.exitCode === null && !process.child.signalCode && process.child.pid) process.child.kill();
  await process.done;
  children.delete(process);
}

async function command(args, token = auth, env = {}) {
  const process = start(native, args, { ...env, NERDFLIX_ADMIN_TOKEN: token });
  let output = "", errors = "";
  process.child.stdout.setEncoding("utf8").on("data", (s) => { output += s; });
  process.child.stderr.setEncoding("utf8").on("data", (s) => { errors += s; });
  const code = await process.done;
  children.delete(process);
  return { code, output, errors };
}

async function listenAddress(process) {
  const lines = createInterface({ input: process.child.stdout });
  try {
    return await Promise.race([
      (async () => {
        for await (const line of lines) {
          const address = /^Nerdflix listening on (.+)$/.exec(line)?.[1];
          if (address) return "http://" + address;
        }
        throw new Error("Server ended before readiness");
      })(),
      delay(30000, undefined, { ref: false }).then(() => { throw new Error("Timed out awaiting readiness"); }),
    ]);
  } finally {
    lines.close();
  }
}

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function hashFile(path) {
  const digest = createHash("sha256");
  for await (const part of createReadStream(path)) digest.update(part);
  return digest.digest("hex");
}

async function sampleProcess(pid) {
  const sampler = spawn(process.env.NERDFLIX_BENCH_PYTHON ?? "python",
    [join(repo, "server/scripts/rust-process-tree.py"), String(pid)],
    { env: systemEnv, stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(sampler, "close");
  void exited.catch(() => {});
  const lines = createInterface({ input: sampler.stdout });
  const next = lines[Symbol.asyncIterator]();
  try {
    const ready = await Promise.race([next.next(), exited.then(() => ({ value: "" }))]);
    assert.equal(ready.value, "ready", "upload memory sampler did not start");
    return async () => {
      sampler.stdin.end();
      const [result, [status]] = await Promise.all([next.next(), exited]);
      lines.close();
      assert.equal(status, 0);
      return JSON.parse(result.value);
    };
  } catch (error) {
    sampler.stdin.end();
    lines.close();
    await exited.catch(() => {});
    throw error;
  }
}

// Put backpressure on the real upload endpoint so transient buffering is visible to the sampler.
async function verifySustainedUpload(base, server, library) {
  const size = 256 * 1024 * 1024;
  const name = "Sustained upload (fixture).bin";
  const input = join(work, name);
  const file = await open(input, "w");
  try {
    await file.truncate(size);
    const marker = Buffer.from("Nerdflix sustained upload fixture");
    await file.write(marker, 0, marker.length, 0);
    await file.write(marker, 0, marker.length, size - marker.length);
  } finally {
    await file.close();
  }
  const operations = [];
  let sent = 0;
  const uploadPath = new URL("/api/upload", base).pathname;
  const proxy = createServer((incoming, response) => {
    const path = new URL(incoming.url, base);
    operations.push(path.pathname);
    const outbound = httpRequest(path, { method: incoming.method, headers: incoming.headers });
    outbound.on("response", (upstream) => {
      response.writeHead(upstream.statusCode, upstream.headers);
      upstream.pipe(response);
    });
    outbound.on("error", () => { if (!response.headersSent) response.writeHead(502).end(); });
    response.on("close", () => outbound.destroy());
    const body = path.pathname === uploadPath ? new Transform({
      transform(chunk, _encoding, callback) {
        sent += chunk.length;
        setTimeout(callback, Math.ceil(chunk.length / (32 << 20) * 1000), null, chunk);
      },
    }) : new Transform({ transform(chunk, _encoding, callback) { callback(null, chunk); } });
    void pipeline(incoming, body, outbound).catch(() => outbound.destroy());
  }).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const origin = "http://127.0.0.1:" + proxy.address().port;
  let sampleServer, sampleUploader;
  try {
    sampleServer = await sampleProcess(server.child.pid);
    const transfer = start(native, ["upload", origin, String(library), input], { NERDFLIX_ADMIN_TOKEN: auth });
    let progress = "";
    transfer.child.stdout.resume();
    transfer.child.stderr.setEncoding("utf8").on("data", (chunk) => { progress += chunk; });
    sampleUploader = await sampleProcess(transfer.child.pid);
    const started = performance.now();
    assert.equal(await transfer.done, 0, progress);
    children.delete(transfer);
    const elapsed = Math.round(performance.now() - started);
    const [serverMemory, uploaderMemory] = await Promise.all([sampleServer(), sampleUploader()]);
    sampleServer = sampleUploader = undefined;
    assert.ok(elapsed >= 3000, "fixture must sustain the transfer long enough to observe buffering");
    assert.ok(serverMemory.samples >= 20 && uploaderMemory.samples >= 20, "insufficient memory samples");
    assert.ok(serverMemory.peakTreeMiB > 0 && serverMemory.peakTreeMiB < 128, JSON.stringify(serverMemory));
    assert.ok(uploaderMemory.peakTreeMiB > 0 && uploaderMemory.peakTreeMiB < 128, JSON.stringify(uploaderMemory));
    assert.deepEqual(operations, ["/api/upload", "/api/scan"]);
    assert.match(progress, new RegExp("Uploaded " + size + "/" + size + " bytes"));
    const published = join(movies, name);
    assert.equal(sent, size);
    assert.equal((await stat(published)).size, size);
    assert.equal(await hashFile(published), await hashFile(input));

    const interrupted = join(work, "Interrupted sustained upload.bin");
    const source = await open(interrupted, "w");
    try { await source.truncate(size); }
    finally { await source.close(); }
    operations.length = 0;
    sent = 0;
    const expected = (await readdir(movies)).sort();
    const cancelled = start(native, ["upload", origin, String(library), interrupted], { NERDFLIX_ADMIN_TOKEN: auth });
    cancelled.child.stdout.resume();
    cancelled.child.stderr.resume();
    let staged = false;
    for (let attempt = 0; attempt < 120; attempt++) {
      staged = (await readdir(movies)).some((entry) => entry.endsWith(".part"));
      if (staged && sent >= 4 * 1024 * 1024) break;
      await delay(25);
    }
    assert.ok(staged && sent >= 4 * 1024 * 1024 && sent < size, "cancel only after bytes reach the staging file");
    await stop(cancelled);
    for (let attempt = 0; attempt < 120; attempt++) {
      if ((await readdir(movies)).sort().join("\n") === expected.join("\n")) break;
      await delay(25);
    }
    assert.deepEqual((await readdir(movies)).sort(), expected);
    assert.deepEqual(operations, ["/api/upload"]);
    console.log("Sustained native upload:", JSON.stringify({
      bytes: size, elapsedMs: elapsed, server: serverMemory, uploader: uploaderMemory,
    }));
  } finally {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    await Promise.allSettled([sampleServer?.(), sampleUploader?.()]);
  }
}
async function verifyDiscImport(base, library, api) {
  const tools = join(work, "optical helper fixture");
  const stage = join(work, "native disc staging");
  const audio = join(work, "fixture.flac");
  const video = join(work, "fixture.mkv");
  const transcript = join(work, "helper calls");
  await mkdir(tools);
  await mkdir(stage);
  const helper = join(tools, "makemkvcon64" + suffix);
  if (process.env.NERDFLIX_OPTICAL_HELPER_BIN) {
    await copyFile(process.env.NERDFLIX_OPTICAL_HELPER_BIN, helper);
  } else {
    execFileSync("rustc", [join(repo, "test-fixtures/optical-helper.rs"), "-o", helper]);
  }
  await copyFile(helper, join(tools, "cyanrip" + suffix));
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=24",
    "-t", "0.25", "-c:v", "libx264", video]);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=330",
    "-t", "0.25", "-c:a", "flac", audio]);
  const path = Object.keys(systemEnv).find(key => key.toLowerCase() === "path") ?? "PATH";
  const env = {
    [path]: tools + delimiter + (systemEnv[path] ?? ""),
    TMP: stage, TEMP: stage, TMPDIR: stage,
    NERDFLIX_FIXTURE_OPTICAL_LOG: transcript,
    NERDFLIX_FIXTURE_OPTICAL_VIDEO: video,
    NERDFLIX_FIXTURE_OPTICAL_AUDIO: audio,
  };
  const source = ["import-disc", base, String(library), "Q:", "video"];
  const baseline = (await readdir(movies)).sort();
  const denied = await command([...source, "4"], "wrong-token", env);
  assert.notEqual(denied.code, 0);
  await assert.rejects(readFile(transcript), { code: "ENOENT" });
  const invalid = await command([...source, "4", "99"], auth, env);
  assert.notEqual(invalid.code, 0);
  assert.match(invalid.errors, /choose titles listed by disc-info/);
  const failed = await command([...source, "4", "8"], auth, env);
  assert.notEqual(failed.code, 0);
  assert.match(failed.errors, /fixture read error/);
  assert.deepEqual((await readdir(movies)).sort(), baseline);
  assert.deepEqual(await readdir(stage), []);

  if (process.platform !== "win32") {
    const cancelled = start(native, [...source, "9"], { ...env, NERDFLIX_ADMIN_TOKEN: auth });
    let progress = "";
    cancelled.child.stdout.resume();
    cancelled.child.stderr.setEncoding("utf8").on("data", chunk => { progress += chunk; });
    try {
      for (let index = 0; index < 100 && !progress.includes("20%"); index++) await delay(50);
      assert.match(progress, /Reading the disc.*20%/);
      assert.ok(cancelled.child.kill("SIGINT"));
      assert.notEqual(await cancelled.done, 0);
      assert.match(progress, /cancelled/);
      assert.deepEqual((await readdir(movies)).sort(), baseline);
      assert.deepEqual(await readdir(stage), []);
    } finally {
      await stop(cancelled);
    }
  }

  const finished = await command([...source, "4", "7"], auth, env);
  assert.equal(finished.code, 0, finished.errors);
  assert.match(finished.output, /Imported 2 file\(s\) and ran a library scan/);
  assert.match(finished.errors, /Reading the disc.*10%/);
  const titles = ["Fixture Disc - S01E01.mkv", "Fixture Disc - S01E02.mkv"];
  for (const title of titles) assert.equal(await hashFile(join(movies, title)), await hashFile(video));

  const music = join(media, "Music");
  await mkdir(music);
  const categories = await (await api("/api/categories")).json();
  const musicCategory = categories.find(category => category.type === "audio");
  assert.ok(musicCategory);
  const response = await api("/api/libraries", "POST", { name: "Disc music fixture", path: music, categoryId: musicCategory.id });
  assert.equal(response.status, 200);
  const musicLibrary = await response.json();
  const cd = await command(["import-disc", base, String(musicLibrary.id), "Q:", "audio"], auth, env);
  assert.equal(cd.code, 0, cd.errors);
  assert.match(cd.output, /Imported 1 file\(s\) and ran a library scan/);
  const track = "Fixture Album - 01 - Track.flac";
  assert.equal(await hashFile(join(music, track)), await hashFile(audio));
  const calls = await readFile(transcript, "utf8");
  assert.match(calls, /-R\|1/);
  assert.match(calls, /-R\|0\|-Q/);
  assert.deepEqual(await readdir(stage), []);
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const name of [...titles, track]) {
      assert.ok(database.prepare("SELECT id FROM media WHERE path LIKE ?").get("%" + name), "scan indexed " + name);
    }
  } finally {
    database.close();
  }
  console.log("Disc import rejected invalid and failed rips, transferred prepared video and audio, and indexed every imported file");
}

try {
  await mkdir(movies, { recursive: true });
  const clip = join(work, "tuner.ts");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=160x90:r=24",
    "-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", "-c:v", "libx264", "-c:a", "aac", "-f", "mpegts", clip]);
  const sustained = join(work, "sustained.ts");
  execFileSync("ffmpeg", ["-v", "error", "-stream_loop", "9", "-i", clip, "-c", "copy", "-f", "mpegts", sustained]);
  const liveBytes = await readFile(sustained);
  assert.ok(liveBytes.length > 128 << 10);
  const tunerEvents = new EventEmitter();
  tuner = createServer((req, res) => {
    if (req.url === "/lineup.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ GuideNumber: "2.1", GuideName: "Fixture tuner" }]));
    } else if (req.url === "/auto/v2.1") {
      res.writeHead(200, { "content-type": "video/mp2t" });
      createReadStream(clip).pipe(res);
    } else if (req.url === "/auto/v7.2") {
      // Feed enough data for probing, then throttle the tail so the producer
      // stays alive while a second viewer tries to reserve the same tuner.
      let offset = 128 << 10;
      res.writeHead(200, { "content-type": "video/mp2t" });
      res.write(liveBytes.subarray(0, offset));
      const timer = setInterval(() => {
        if (offset >= liveBytes.length) {
          res.end();
          clearInterval(timer);
          return;
        }
        res.write(liveBytes.subarray(offset, offset + 1880));
        offset += 1880;
      }, 250);
      res.once("close", () => {
        clearInterval(timer);
        tunerEvents.emit("released", offset);
      });
    } else {
      res.writeHead(404).end();
    }
  }).listen(0, "127.0.0.1");
  await once(tuner, "listening");
  const tunerPort = tuner.address().port;
  const server = start(binary, [], {
    ADMIN_TOKEN: auth, DB_PATH: dbPath, DATA_DIR: join(work, "data"), WEB_DIR: join(repo, "web"),
    MEDIA_ROOT: media, HLS_DIR: join(work, "hls"), REMOTES_DIR: join(work, "remotes"), PORT: "0", BIND: "127.0.0.1",
    HW_ENCODER: "off",
  });
  const base = await listenAddress(server);
  const api = (path, method = "GET", body) => fetch(base + path, {
    method, signal: AbortSignal.timeout(10000),
    headers: { authorization: "Bearer " + auth, ...(body ? { "content-type": "application/json" } : {}) },
    body: body && JSON.stringify(body),
  });
  const add = await api("/api/libraries", "POST", { name: "Upload fixture", path: movies, categoryId: 1 });
  assert.equal(add.status, 200);
  await add.arrayBuffer();
  const libraries = await command(["libraries", base]);
  assert.equal(libraries.code, 0, libraries.errors);
  const library = JSON.parse(libraries.output).find(({ name }) => name === "Upload fixture");
  assert.ok(library?.id);

  const largeName = "A clip with spaces.mp4";
  const upload = join(work, largeName);
  const uploadBytes = Buffer.alloc(24 << 20, 0x31);
  await writeFile(upload, uploadBytes);
  const denied = await command(["upload", base, String(library.id), upload], "wrong-token");
  assert.notEqual(denied.code, 0);
  assert.deepEqual(await readdir(movies), []);
  for (const name of [largeName, "A clip with spaces (1).mp4"]) {
    const result = await command(["upload", base, String(library.id), upload]);
    assert.equal(result.code, 0, result.errors);
    assert.match(result.errors, /Uploaded 25165824\/25165824 bytes/);
    assert.equal(hash(await readFile(join(movies, name))), hash(uploadBytes));
  }
  const uploaded = ["A clip with spaces (1).mp4", largeName];
  assert.deepEqual((await readdir(movies)).sort(), uploaded);
  const partial = httpRequest(base + "/api/upload?library=" + library.id + "&name=interrupted.mp4", {
    method: "POST",
    headers: { authorization: "Bearer " + auth, "content-type": "application/octet-stream", "content-length": 1 << 20 },
  });
  partial.on("error", () => {});
  try {
    partial.write(Buffer.alloc(16 << 10, 7));
    for (let i = 0; i < 100; i++) {
      if ((await readdir(movies)).some((name) => name.endsWith(".part"))) break;
      assert.ok(i < 99, "server did not begin staging the interrupted upload");
      await delay(25);
    }
  } finally {
    partial.destroy();
  }
  for (let i = 0; i < 100; i++) {
    if ((await readdir(movies)).sort().join() === uploaded.join()) break;
    assert.ok(i < 99, "interrupted upload left a partial or visible file");
    await delay(25);
  }
  if (process.env.NERDFLIX_TEST_LARGE_UPLOAD === "1") await verifySustainedUpload(base, server, library.id);
  if (process.env.NERDFLIX_TEST_DISC_IMPORT === "1") await verifyDiscImport(base, library.id, api);
  await writeFile(join(movies, "clip.mp4"), "abcdefgh");
  const registration = await api("/api/agents", "POST", { name: "Native sharing fixture" });
  assert.equal(registration.status, 200);
  const { id, token } = await registration.json();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const key = db.prepare("SELECT v FROM settings WHERE k='agent_relay_key'").get().v;
  db.close();
  const relay = base + "/agent-relay/" + key + "/" + id;
  const config = join(work, "share fixture.json");
  await writeFile(config, JSON.stringify({
    // A bound port with a non-Nerdflix response gives a deterministic failed first rung.
    server: "http://127.0.0.1:" + tunerPort, alt: [base],
    folders: [{ name: "Local movies", dir: movies }],
    hdhr: "http://127.0.0.1:" + tunerPort, tuner_stream_port: tunerPort, max_streams: 1,
  }));
  const sharing = () => start(native, ["share", config], { NERDFLIX_AGENT_KEY: token });
  async function awaitAgent() {
    for (let n = 0; n < 80; n++) {
      const agents = await (await api("/api/agents")).json();
      if (agents.find((agent) => agent.id === id)?.online) return;
      await delay(100);
    }
    assert.fail("Sharing agent did not connect");
  }
  const watch = (path, init = {}) => fetch(relay + path, { signal: AbortSignal.timeout(10000), ...init });
  let agent = sharing();
  await awaitAgent();
  assert.deepEqual(await (await api("/api/agents/" + id + "/folders")).json(), { folders: ["Local movies"] });
  const range = await watch("/fs/Local%20movies/clip.mp4", { headers: { range: "bytes=2-5" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-range"), "bytes 2-5/8");
  assert.equal(await range.text(), "cdef");
  const head = await watch("/fs/Local%20movies/clip.mp4", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "8");
  assert.equal(await head.text(), "");
  const lineup = await watch("/hdhr/lineup.json");
  assert.equal(lineup.status, 200);
  assert.equal((await lineup.json())[0].GuideNumber, "2.1");
  const stream = await watch("/hdhr/auto/v2.1");
  assert.equal(stream.status, 200);
  const bytes = Buffer.from(await stream.arrayBuffer());
  assert.ok(bytes.length > 188 && bytes[0] === 0x47);
  const result = join(work, "agent-output.ts");
  await writeFile(result, bytes);
  execFileSync("ffmpeg", ["-v", "error", "-i", result, "-f", "null", "-"]);
  const released = once(tunerEvents, "released");
  const viewer = new AbortController();
  const keepAlive = setTimeout(() => viewer.abort(), 15000);
  try {
    const active = await watch("/hdhr/auto/v7.2", { signal: viewer.signal });
    assert.equal(active.status, 200);
    const reader = active.body.getReader();
    try {
      const chunk = await reader.read();
      assert.ok(!chunk.done && chunk.value.length > 0);
      const busy = await watch("/hdhr/auto/v2.1");
      assert.equal(busy.status, 503);
      assert.equal(await busy.text(), "all tuners busy");
    } finally {
      viewer.abort();
      reader.releaseLock();
    }
    const [offset] = await Promise.race([
      released,
      delay(8000, undefined, { ref: false }).then(() => { throw new Error("Tuner stayed open after viewer disconnected"); }),
    ]);
    assert.ok(offset < liveBytes.length, "viewer departure closed the tuner before EOF");
  } finally {
    clearTimeout(keepAlive);
    viewer.abort();
  }
  const availableBy = Date.now() + 5000;
  for (;;) {
    const free = await watch("/hdhr/auto/v2.1");
    if (free.status === 200) {
      assert.ok((await free.arrayBuffer()).byteLength > 188);
      break;
    }
    assert.equal(free.status, 503);
    assert.equal(await free.text(), "all tuners busy");
    assert.ok(Date.now() < availableBy, "transcode retained its slot after the upstream connection closed");
    await delay(50);
  }
  await stop(agent);
  agent = sharing();
  const restarted = await watch("/fs/Local%20movies/clip.mp4");
  assert.equal(restarted.status, 200);
  assert.equal(await restarted.text(), "abcdefgh");
  await stop(agent);
  await stop(server);
  console.log("Native uploads, denial, hashes and interrupted-transfer cleanup, agent failover, HEAD, ranges, tuner transcode, stream limit, disconnect and restart passed");
} finally {
  await Promise.allSettled([...children].map(stop));
  if (tuner) {
    tuner.closeAllConnections();
    await new Promise((resolve) => tuner.close(resolve));
  }
  await rm(work, { recursive: true, force: true, maxRetries: 8 });
}
