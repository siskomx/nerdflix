import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { buildApp } from "../src/app.js";
import { HlsManager } from "../src/hls.js";
import { openDb, scan } from "../src/library.js";
import { probeFiles } from "../src/jobs.js";
import { makeZip, SAMPLE_EPUB } from "../src/logic/epubfixture.js";

const root = mkdtempSync(join(tmpdir(), "nerdflix-parity-"));
const executable = resolve(process.env.NERDFLIX_RUST_BIN ?? join("..", "server-rust", "target", "debug",
  process.platform === "win32" ? "nerdflix-server.exe" : "nerdflix-server"));
const admin = "parity-admin";
const device = "parity-device";
const media = join(root, "media"), web = resolve("../web");
const baselineDb = join(root, "typescript.db"), rustDb = join(root, "rust.db");
const lanBase = "http://nerdflix.test:8080";
let baseline: Awaited<ReturnType<typeof buildApp>> | undefined;
let child: ReturnType<typeof spawn> | undefined;
let db: ReturnType<typeof openDb> | undefined;
let provider: Server | undefined;
try {
  mkdirSync(media);
  const movie = join(media, "The.Fixture.2024.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=teal:s=160x90:r=24",
    "-f", "lavfi", "-i", "sine=frequency=480", "-t", "2", "-c:v", "libx264", "-c:a", "aac", movie]);
  const fixture = openDb(baselineDb);
  try {
    scan(media, fixture, 1_700_000_000_000);
    await probeFiles(fixture);
    fixture.prepare("UPDATE media SET genres = ?, certification = 'PG', rating = 7.5, language = 'en'").run('["Comedy"]');
    fixture.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    fixture.close();
  }
  cpSync(baselineDb, rustDb);

  db = openDb(baselineDb);
  baseline = await buildApp({
    db, adminToken: admin, mediaRoot: media, webDir: web, dataDir: join(root, "ts-data"), port: 8080,
    lanBase, hls: new HlsManager({ baseDir: join(root, "ts-hls"), encoder: "libx264" }),
  });
  const tsBase = await baseline.app.listen({ host: "127.0.0.1", port: 0 });
  child = spawn(executable, [], { env: {
    ...process.env, ADMIN_TOKEN: admin, PORT: "0", BIND: "127.0.0.1", PUBLIC_URL: lanBase, TMDB_API_KEY: "", HW_ENCODER: "off",
    HEARTBEAT_URL: "", BACKUP_COPY_DIR: "", BACKUP_PUT_URL: "", RIP_DIR: "",
    DIRECT_HOSTNAME: "", DIRECT_CF_TOKEN: "", REMOTES_DIR: join(root, "rs-remotes"),
    DB_PATH: rustDb, MEDIA_ROOT: media, WEB_DIR: web, DATA_DIR: join(root, "rs-data"), HLS_DIR: join(root, "rs-hls"),
  }, stdio: ["ignore", "pipe", "inherit"] });
  const rustBase = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Rust server readiness timed out")), 15_000);
    child!.once("error", reject);
    child!.once("exit", code => reject(new Error(`Rust server exited with ${code}`)));
    const lines = createInterface({ input: child!.stdout! });
    lines.on("line", line => {
      const address = /^Nerdflix listening on (.*)$/.exec(line)?.[1];
      if (address) {
        clearTimeout(timer);
        resolve(`http://${address}`);
      }
    });
    child!.once("close", () => clearTimeout(timer));
  });

  const routes = ["/api/health", "/api/v1/health", "/api/me", "/api/v1/me", "/api/endpoints", "/api/profiles",
    "/api/settings", "/api/categories", "/api/movies", "/api/movies/facets", "/api/movies?genre=Comedy&group=decade",
    "/api/movies?genre=Horror", "/api/shows", "/api/media/1", "/api/media/1/markers", "/api/search?q=fixtu",
    "/api/search?q=ficture", "/api/watchlist", "/api/history", "/api/continue", "/api/music/albums", "/api/collections", "/api/playlists"];
  const call = (base: string, path: string, method = "GET", body?: unknown, token: string | null = admin) =>
    fetch(base + path, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(25_000),
    });
  let compared = 0;
  const compare = async (path: string, method = "GET", body?: unknown, token: string | null = admin) => {
    const [old, rust] = await Promise.all([call(tsBase, path, method, body, token), call(rustBase, path, method, body, token)]);
    assert.equal(rust.status, old.status, `${method} ${path} status`);
    assert.deepEqual(await rust.json(), await old.json(), `${method} ${path} body`);
    compared++;
  };
  const apiMethods = async (base: string) => {
    const spec = await (await call(base, "/api/openapi.json", "GET", undefined, null)).json();
    return Object.entries(spec.paths as Record<string, Record<string, unknown>>).flatMap(([path, methods]) =>
      Object.keys(methods).map(method => `${method.toUpperCase()} ${path.replace(/\{[^}]+\}/g, "{}")}`),
    ).sort();
  };
  const [oldMethods, rustMethods] = await Promise.all([apiMethods(tsBase), apiMethods(rustBase)]);
  assert.deepEqual(rustMethods, oldMethods, "registered API methods");
  const inventory = readFileSync(resolve("../docs/rust-port/routes.csv"), "utf8").trim().split(/\r?\n/).slice(1)
    .map(line => line.split(","));
  const expected = inventory.filter(([, , path]) => path.startsWith("/api/"))
    .map(([, method, path]) => method + " " + path.replace(/^\/api\//, "/api/v1/").replace(/:\w+|\*/g, "{}")).sort();
  assert.deepEqual(oldMethods, expected, "route inventory drift");
  assert.deepEqual(inventory.filter(([, , path]) => !path.startsWith("/api/")).map(([, method, path]) => method + " " + path).sort(),
    ["GET /agent-relay/:key/:id/*", "HEAD /agent-relay/:key/:id/*"]);
  await compare("/api/openapi.json", "GET", undefined, null);
  for (const path of routes) await compare(path);
  await compare("/api/me", "GET", undefined, null);
  await compare("/api/profiles", "POST", { name: "Kids", kids: true, maxRating: "G" });
  await compare("/api/pair/poll", "POST", { code: "000000", pollSecret: "invalid" }, null);
  await compare("/api/media/1/progress", "PUT", { pos: 42, duration: 100 });
  await compare("/api/history");
  await compare("/api/continue");
  await compare("/api/watchlist/1", "PUT");
  const invalidDelete = async (base: string) => {
    const response = await fetch(base + "/api/watchlist/1", {
      method: "DELETE", headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    });
    assert.equal(response.status, 400);
    return response.text();
  };
  assert.equal(await invalidDelete(rustBase), await invalidDelete(tsBase));
  await compare("/api/watchlist");
  await compare("/api/playlists", "POST", { name: "Favorites" });
  await compare("/api/playlists/1/items", "POST", { ids: [1, 1, 99] });
  await compare("/api/playlists/1/order", "PUT", { ids: [1] });
  await compare("/api/playlists/1");
  await compare("/api/collections", "POST", { name: "Films" });
  await compare("/api/collections/1/items", "POST", { ids: [1] });
  await compare("/api/collections");
  await compare("/api/pin", "PUT", { pin: "2718" });
  await compare("/api/pin/verify", "POST", { pin: "2718" });
  await compare("/api/pin/verify", "POST", { pin: "1234" });

  // Write each hashed PIN with one server, then verify it against the other server's database.
  const settings = (connection: ReturnType<typeof openDb>) => connection.prepare("SELECT v FROM settings WHERE k = 'admin_pin'").get()!.v;
  const rustFixture = openDb(rustDb);
  try {
    const oldPin = settings(db), newPin = settings(rustFixture);
    rustFixture.prepare("UPDATE settings SET v = ? WHERE k = 'admin_pin'").run(oldPin);
    db.prepare("UPDATE settings SET v = ? WHERE k = 'admin_pin'").run(newPin);
  } finally {
    rustFixture.close();
  }
  await compare("/api/pin/verify", "POST", { pin: "2718" });

  const sessions = await Promise.all([tsBase, rustBase].map(async base => {
    const pair = await (await call(base, "/api/pair/start", "POST", { name: device }, null)).json();
    assert.match(pair.code, /^\d{6}$/);
    assert.match(pair.pollSecret, /^[a-f0-9]{32}$/);
    assert.equal((await call(base, "/api/pair/approve", "POST", { code: pair.code })).status, 200);
    const poll = () => call(base, "/api/pair/poll", "POST", { code: pair.code, pollSecret: pair.pollSecret }, null);
    const approved = await (await poll()).json();
    assert.equal(approved.status, "approved");
    assert.equal((await (await poll()).json()).status, "expired");
    assert.deepEqual(await (await call(base, "/api/me", "GET", undefined, approved.token)).json(),
      { kind: "admin", id: 1, profile: 1, profileName: "Admin", locked: false });

    const direct = await (await call(base, "/api/media/1/playback", "POST", {})).json();
    assert.equal(direct.mode, "direct");
    const response = await fetch(base + direct.url, { headers: { range: "bytes=0-15" } });
    assert.equal(response.status, 206);
    assert.equal((await response.arrayBuffer()).byteLength, 16);
    assert.equal((await call(base, direct.url + "a", "GET", undefined, null)).status, 401);

    const transcode = await (await call(base, "/api/media/1/playback", "POST", { forceTranscode: true })).json();
    assert.equal(transcode.mode, "hls");
    const playlist = await (await call(base, transcode.url, "GET", undefined, null)).text();
    const segment = playlist.split(/\r?\n/).find(line => /^seg\d{5}\.ts$/.test(line));
    assert.ok(segment, playlist);
    const data = await call(base, `/api/hls/${transcode.sid}/${segment}`, "GET", undefined, null);
    assert.equal(data.status, 200);
    assert.equal(new Uint8Array(await data.arrayBuffer())[0], 0x47, "MPEG-TS sync byte");
    assert.equal((await call(base, `/api/hls/${transcode.sid}`, "DELETE")).status, 200);
    return { ...direct, url: "<signed>" };
  }));
  assert.deepEqual(sessions[0], sessions[1], "direct playback metadata");
  await compare("/api/pangolin");
  await compare("/api/pangolin", "PUT", { url: "https://nerdflix.invalid/path" });
  await compare("/api/pangolin", "PUT", { url: "" });
  await compare("/api/webhooks");
  await compare("/api/webhooks", "POST", { url: "http://127.0.0.1/hook", events: ["play"] });
  await compare("/api/scrobble");
  await compare("/api/scrobble", "PUT", { listenbrainzToken: "invalid" });
  await compare("/api/library/detect-markers", "POST");
  await compare("/api/rip/disc");
  await compare("/api/agents");
  await compare("/api/agent/poll", "GET", undefined, "wrong-agent-token");
  await Promise.all([tsBase, rustBase].map(async (base, index) => {
    const agentResponse = await call(base, "/api/agents", "POST", { name: "Fixture agent" });
    assert.equal(agentResponse.status, 200);
    const { id, token } = await agentResponse.json();
    const poll = call(base, "/api/agent/poll", "GET", undefined, token);
    for (let attempt = 0; attempt < 30; attempt++) {
      const [agent] = await (await call(base, "/api/agents")).json();
      if (agent.online) break;
      assert.ok(attempt < 29, "agent appeared online");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const folders = call(base, `/api/agents/${id}/folders`);
    const job = await (await poll).json();
    assert.equal(job.path, "/fs/index.json");
    const send = (jobId: string, content: string, status: number, type: string, meta?: object) =>
      fetch(`${base}/api/agent/jobs/${jobId}`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream",
          "x-status": String(status), "x-type": type, ...(meta ? { "x-meta": JSON.stringify(meta) } : {}) },
        body: content, signal: AbortSignal.timeout(5000),
      });
    const answer = send(job.id, JSON.stringify(["Fixture Folder", 7]), 200, "application/json");
    assert.deepEqual(await (await folders).json(), { folders: ["Fixture Folder"] });
    assert.deepEqual(await (await answer).json(), { ok: true });
    const connection = index === 0 ? db! : openDb(rustDb);
    try {
      const key = connection.prepare("SELECT v FROM settings WHERE k = 'agent_relay_key'").get()!.v;
      const relay = `/agent-relay/${key}/${id}/fs/Fixture%20Folder/clip.mp4`;
      assert.equal((await fetch(base + relay, { headers: { "x-forwarded-for": "192.0.2.123" } })).status, 404);
      const relayPoll = call(base, "/api/agent/poll", "GET", undefined, token);
      const download = fetch(base + relay, { headers: { range: "bytes=2-5" }, signal: AbortSignal.timeout(5000) });
      const relayJob = await (await relayPoll).json();
      assert.equal(relayJob.range, "bytes=2-5");
      const relayAnswer = send(relayJob.id, "cdef", 206, "video/mp4", { length: 4, range: "bytes 2-5/8" });
      const partial = await download;
      assert.equal(partial.status, 206);
      assert.equal(partial.headers.get("content-range"), "bytes 2-5/8");
      assert.equal(await partial.text(), "cdef");
      assert.deepEqual(await (await relayAnswer).json(), { ok: true });
      const headPoll = call(base, "/api/agent/poll", "GET", undefined, token);
      const headersOnly = fetch(base + relay, { method: "HEAD", signal: AbortSignal.timeout(5000) });
      const headJob = await (await headPoll).json();
      assert.equal(headJob.method, "HEAD");
      // The Fastify relay cancels the agent upload as soon as it has HEAD metadata.
      const headAnswer = send(headJob.id, "", 200, "video/mp4", { length: 8 }).then(
        response => response.status, error => index === 0 && error.cause?.code === "UND_ERR_SOCKET" ? "cancelled" : error);
      const head = await headersOnly;
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-length"), "8");
      assert.equal(await head.text(), "");
      const uploadStatus = await headAnswer;
      if (uploadStatus !== "cancelled") assert.equal(uploadStatus, 200);
      assert.equal((await call(base, "/api/agents/rotate-key", "POST")).status, 200);
      assert.equal((await fetch(base + relay)).status, 404);
    } finally {
      if (index !== 0) connection.close();
    }
    assert.equal((await call(base, `/api/agents/${id}`, "DELETE")).status, 200);
  }));
  await compare("/api/agents");
  cpSync(movie, join(media, "Another.Fixture.2025.mp4"));
  writeFileSync(join(media, "fixture.epub"), makeZip(SAMPLE_EPUB));
  await compare("/api/scan", "POST");
  await compare("/api/search?q=another");
  await compare("/api/media/1/chapters");
  await compare("/api/media/1/lyrics");
  await compare("/api/dns", "PUT", { id: "ABCDEF" });
  await compare("/api/dns");
  await compare("/api/keys");
  await compare("/api/app/tv");
  await compare("/api/app/phone", "GET", undefined, null);
  const books = await Promise.all([tsBase, rustBase].map(async base => {
    const list = await (await call(base, "/api/books")).json();
    assert.equal(list[0].title, "Tom & Jerry");
    const book = await (await call(base, "/api/books/" + list[0].id)).json();
    const chapter = await call(base, book.base + book.spine[0], "GET", undefined, null);
    assert.equal(chapter.status, 200);
    assert.match(chapter.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(await chapter.text(), "<p>one</p>");
    assert.equal((await call(base, book.base.replace(/\w\/$/, "X/") + book.spine[0], "GET", undefined, null)).status, 401);
    return { ...book, base: "<signed>" };
  }));
  assert.deepEqual(books[0], books[1], "EPUB metadata, reading order and table of contents");
  await compare("/api/books/1/progress", "PUT", { loc: "0:0.5", pct: 0.25 });
  await compare("/api/continue/book/1", "DELETE");
  await compare("/api/categories", "POST", { name: "Retro", type: "games" });
  const retro = join(media, "Retro");
  mkdirSync(retro);
  await compare("/api/libraries", "POST", { name: "Retro", path: retro, categoryId: 7 });
  const rom = "fixture rom bytes";
  const uploaded = [];
  for (const base of [tsBase, rustBase]) {
    const response = await fetch(base + "/api/upload?library=2&name=Fixture.nes", {
      method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/octet-stream" }, body: rom,
    });
    assert.equal(response.status, 200);
    uploaded.push((await response.json()).name);
  }
  assert.deepEqual(uploaded.sort(), ["Fixture (1).nes", "Fixture.nes"], "uploads never overwrite an existing name");
  await compare("/api/scan", "POST");
  await compare("/api/games/1/state", "PUT", { data: "dGVzdA==" });
  await compare("/api/games/1/state");
  await compare("/api/media/2/edits", "PUT", { title: "Edited", year: 2020 });
  await compare("/api/media/2/edits");
  await compare("/api/media/2/match", "PUT", { tmdbId: null });
  await compare("/api/metadata/refresh", "POST");
  const backup = await (await call(tsBase, "/api/backup")).json();
  await compare("/api/backup", "POST", { ...backup, devices: [] });
  const snapshots = await Promise.all([tsBase, rustBase].map(async base => {
    const state = await (await call(base, "/api/backup")).json();
    const { exportedAt, devices, profiles, ...snapshot } = state;
    assert.ok(!Number.isNaN(Date.parse(exportedAt)));
    assert.equal(devices.length, 1);
    return { ...snapshot, profiles: profiles.map(({ created_at, ...profile }: { created_at: number }) => profile) };
  }));
  assert.deepEqual(snapshots[0], snapshots[1], "backup schema and portable settings");
  await compare("/api/tv/favs", "PUT", ["t12", "l7", "t12"]);
  await compare("/api/tv/favs");
  await compare("/api/tv/channels", "POST", { name: "Fixture TV", source: { type: "movies" } });
  await compare("/api/tv/guide?at=1704067201000&hours=1");
  await compare("/api/tv/now/1?at=1704067201000");
  await compare("/api/podcasts");
  await compare("/api/podcasts", "POST", { url: "http://127.0.0.1/feed" });
  await compare("/api/librivox?q=");
  const transport = join(root, "live.ts");
  execFileSync("ffmpeg", ["-v", "error", "-stream_loop", "2", "-i", movie, "-c", "copy", "-f", "mpegts", transport]);
  const ts = readFileSync(transport);
  provider = createServer((req, res) => {
    if (req.url === "/stream.ts") {
      res.writeHead(200, { "content-type": "video/mp2t", "content-length": ts.length }).end(ts);
    } else {
      res.writeHead(404).end();
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const source = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  await compare("/api/live/sources", "POST", { type: "m3u", name: "Fixture tuner", url: source,
    content: `#EXTM3U\n#EXTINF:-1 tvg-id="fixture" group-title="Local",Fixture\n${source}/stream.ts\n` });
  await compare("/api/live/sources/1/refresh", "POST");
  await compare("/api/live/channels");
  await compare("/api/live/guide");
  await compare("/api/live/channels/1/nowplaying");
  for (const base of [tsBase, rustBase]) {
    const response = await call(base, "/api/live/channels/1/playback", "POST", {});
    const live = await response.json();
    assert.equal(response.status, 200, JSON.stringify(live));
    assert.equal(live.live, true);
    const playlist = await (await call(base, live.url, "GET", undefined, null)).text();
    assert.match(playlist, /seg\d{5}\.ts/);
    assert.equal((await call(base, `/api/hls/${live.sid}`, "DELETE")).status, 200);
  }
  const upcoming = Date.now() + 60_000;
  await compare("/api/recordings", "POST", { channelId: 1, title: "Later", start: upcoming, stop: upcoming + 30_000 });
  await compare("/api/recordings", "POST", { channelId: 1, title: "Later", start: upcoming, stop: upcoming + 30_000 });
  await compare("/api/recordings/1", "DELETE");
  await compare("/api/recordings");
  const capture = await (await call(rustBase, "/api/recordings", "POST", {
    channelId: 1, title: "Live capture", start: Date.now() - 1000, stop: Date.now() + 5000,
  })).json();
  let recorded;
  for (let attempt = 0; attempt < 50; attempt++) {
    const dvr = await (await call(rustBase, "/api/recordings")).json();
    recorded = dvr.recordings.find((row: { id: number }) => row.id === capture.id);
    if (recorded?.status === "done" || recorded?.status === "failed") break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(recorded?.status, "done", JSON.stringify(recorded));
  assert.ok(readFileSync(join(media, "Recordings", recorded.file)).length > 0);
  execFileSync("ffmpeg", ["-v", "error", "-i", join(media, "Recordings", recorded.file), "-frames:v", "1", "-f", "null", "-"]);

  // Stop Rust before opening its files in the original server. Verify both
  // rollback paths, preserving the post-switch writes and restoring a snapshot.
  assert.equal((await call(rustBase, "/api/media/1/progress", "PUT", { pos: 63, duration: 100 })).status, 200);
  const exit = once(child, "exit");
  child.kill();
  await exit;
  child = undefined;
  const backups = join(root, "rs-data", "backups");
  const snapshot = readdirSync(backups).find(name => /^library-.*\.db$/.test(name));
  assert.ok(snapshot, "Rust startup backup missing");
  const restored = join(root, "restored.db");
  cpSync(join(backups, snapshot), restored);
  for (const path of [rustDb, restored]) {
    const check = openDb(path);
    let original: typeof baseline | undefined;
    try {
      assert.equal(check.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
      assert.deepEqual(check.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(check.prepare("SELECT title FROM media WHERE id = 1").get()!.title,
        db.prepare("SELECT title FROM media WHERE id = 1").get()!.title);
      const pos = () => check.prepare("SELECT pos FROM progress WHERE media_id = 1 AND profile_id = 1").get()?.pos;
      if (path === rustDb) assert.equal(pos(), 63);
      else assert.notEqual(pos(), 63, "restored backup must predate the final Rust write");
      original = await buildApp({
        db: check, adminToken: admin, mediaRoot: media, webDir: web, dataDir: join(root, "rollback-data"),
        lanBase, hls: new HlsManager({ baseDir: join(root, "rollback-hls"), encoder: "libx264" }),
      });
      const address = await original.app.listen({ host: "127.0.0.1", port: 0 });
      assert.equal((await call(address, "/api/media/1/progress", "PUT", { pos: 27, duration: 100 })).status, 200);
      assert.equal(pos(), 27);
    } finally {
      await original?.app.close();
      check.close();
    }
  }
  console.log("TypeScript reopened the Rust database and restored backup, checked integrity and saved progress on both");
  console.log(`Matched ${oldMethods.length} registered API methods and ${compared} HTTP responses plus pairing, signed ranges, PIN storage, agent relay, FFmpeg HLS, and a Rust recording`);
} finally {
  if (child?.pid && child.exitCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  await baseline?.app.close();
  if (provider) await new Promise<void>((resolve, reject) => provider!.close(error => error ? reject(error) : resolve()));
  db?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
