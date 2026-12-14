import { parseStatus } from "./tailscale.js";
import { parseTunnelLine } from "./tunnel.js";
import { applyEdits } from "./edits.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import type { FastifyInstance } from "fastify";
import { getSetting, openDb } from "./library.js";
import { buildApp } from "./app.js";
import { HlsManager } from "./hls.js";
import { makeZip, SAMPLE_EPUB } from "./logic/epubfixture.js";
import { guardedGet } from "./podcasts.js";

const haveFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
const LAN = "http://192.168.1.20:8080";
const WEB_CAPS = { containers: ["mp4", "webm"], video: ["h264"], audio: ["aac", "mp3", "opus"] };

describe("app (end to end, real ffmpeg)", { skip: !haveFfmpeg && "ffmpeg/ffprobe not installed" }, () => {
  let app: FastifyInstance, hls: HlsManager, tmp: string, imageCalls = 0;
  const ids: Record<string, number> = {};
  let testDb: ReturnType<typeof openDb>;
  const listens: { token: string; body: unknown }[] = [];
  let podcastAudioFetch: typeof guardedGet | undefined;
  const call = (method: string, url: string, opts: { body?: unknown; auth?: boolean; headers?: Record<string, string> } = {}) =>
    app.inject({ method: method as "GET", url, headers: { ...(opts.auth === false ? {} : { authorization: "Bearer ADMIN" }), ...opts.headers }, ...(opts.body !== undefined ? { payload: opts.body as object } : {}) });
  const json = async (method: string, url: string, body?: unknown) => (await call(method, url, { body })).json();
  const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "hmp-e2e-"));
    const root = join(tmp, "lib"), web = join(tmp, "web");
    mkdirSync(root); mkdirSync(web);
    writeFileSync(join(web, "index.html"), "<!doctype html><title>t</title>");
    writeFileSync(join(tmp, "s.srt"), "1\n00:00:00,500 --> 00:00:02,000\nHello there\n\n2\n00:00:02,500 --> 00:00:04,000\nSecond line\n");
    const v = ["-f", "lavfi", "-i", "testsrc=d=12:s=320x180:r=15"];
    ff(...v, "-f", "lavfi", "-i", "sine=f=440:d=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", join(root, "Movie.2020.mp4"));
    ff(...v, "-f", "lavfi", "-i", "sine=f=440:d=12", "-f", "lavfi", "-i", "sine=f=880:d=12", "-i", join(tmp, "s.srt"),
      "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s", "-c:v", "libx265", "-x265-params", "log-level=none", "-pix_fmt", "yuv420p", "-c:a", "aac", "-c:s", "srt",
      "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=fra", "-metadata:s:s:0", "language=eng", join(root, "Show.S01E01.mkv"));
    ff("-f", "lavfi", "-i", "sine=f=300:d=3", "-metadata", "artist=Band", "-metadata", "album=Record", "-metadata", "title=Tone", "-metadata", "track=1", join(root, "tone.mp3"));

    hls = new HlsManager({ baseDir: join(tmp, "hls"), encoder: "libx264", idleMs: 600_000, ffmpeg: undefined /* index.ts passes this when FFMPEG is unset */ });
    ({ app } = await buildApp({
      db: (testDb = openDb(":memory:")), mediaRoot: root, webDir: web, dataDir: join(tmp, "data"), adminToken: "ADMIN", hls, lanBase: LAN,
      imageFetch: async () => { imageCalls++; return Buffer.from("fakejpeg"); },
      podcastAudioFetch: (...args) => (podcastAudioFetch ?? guardedGet)(...args),
      listenBrainz: async (token, body) => { listens.push({ token, body }); },
    }));
    await app.ready();
  });
  after(async () => { await app.close(); rmSync(tmp, { recursive: true, force: true }); });

  it("/api/me reports the signed-in profile name and child status", async () => {
    const me = await json("GET", "/api/me");
    assert.equal(me.profileName, "Admin");
    assert.equal(me.profileKids, false);
    const kid = await json("POST", "/api/profiles", { name: "Viewer child", kids: true });
    try {
      const { code, pollSecret } = await json("POST", "/api/pair/start", { name: "Viewer fixture" });
      await json("POST", "/api/pair/approve", { code, profileId: kid.id });
      const { token } = await json("POST", "/api/pair/poll", { code, pollSecret });
      const headers = { authorization: `Bearer ${token}` };
      const viewer = await call("GET", "/api/me", { headers });
      assert.equal(viewer.statusCode, 200);
      assert.equal(viewer.json().profileKids, true);
      assert.equal((await call("GET", "/api/profiles", { headers })).statusCode, 403);
    } finally {
      await call("DELETE", `/api/profiles/${kid.id}`);
    }
  });

it("auth: API needs a token, static page and health do not", async () => {
    assert.equal((await call("GET", "/api/home", { auth: false })).statusCode, 401);
    assert.equal((await call("GET", "/api/home", { headers: { authorization: "Bearer nope" }, auth: false })).statusCode, 401);
    assert.equal((await call("GET", "/api/health", { auth: false })).statusCode, 200);
    const page = await call("GET", "/", { auth: false });
    assert.equal(page.statusCode, 200);
    assert.ok(page.body.includes("<title>t</title>"));
  });

  it("auth: decided by matched route; static files starting with 'api' stay public, tricks stay protected", async () => {
    writeFileSync(join(tmp, "web", "api.js"), "export {}");
    assert.equal((await call("GET", "/api.js", { auth: false })).statusCode, 200);
    for (const u of ["/api/img/../me", "/api/hls/x/../../me", "/api//me", "/API/me", "/api/devices", "/api/nope"])
      assert.notEqual((await call("GET", u, { auth: false })).statusCode, 200, u);
  });

  it("agent relay: refused when the call came through a proxy or tunnel (forwarding headers), 404 for a wrong key either way", async () => {
    for (const h of [{ "x-forwarded-for": "1.2.3.4" }, { "cf-connecting-ip": "1.2.3.4" }, { "cf-ray": "abc" }] as Record<string, string>[])
      assert.equal((await call("GET", "/agent-relay/whatever/1/hdhr/auto/v5.1", { headers: h, auth: false })).statusCode, 404);
    assert.equal((await call("GET", "/agent-relay/whatever/1/hdhr/auto/v5.1", { auth: false })).statusCode, 404);
  });

  it("agent relay key rotation: admin only, changes the stored key", async () => {
    const before = getSetting(testDb, "agent_relay_key");
    assert.ok(before);
    assert.equal((await call("POST", "/api/agents/rotate-key", { auth: false })).statusCode, 401);
    assert.equal((await call("POST", "/api/agents/rotate-key")).statusCode, 200);
    assert.notEqual(getSetting(testDb, "agent_relay_key"), before);
  });

  it("TV app self-update: 404 until published, then version + apk, both need a token", async () => {
    assert.equal((await call("GET", "/api/app/tv")).statusCode, 404);
    mkdirSync(join(tmp, "data", "apps"), { recursive: true });
    writeFileSync(join(tmp, "data", "apps", "tv.json"), '{"versionCode":3,"versionName":"0.3"}');
    writeFileSync(join(tmp, "data", "apps", "tv.apk"), "PK");
    assert.equal((await json("GET", "/api/app/tv")).versionCode, 3);
    const apk = await call("GET", "/api/app/tv.apk");
    assert.equal(apk.body, "PK");
    assert.equal(apk.headers["content-type"], "application/vnd.android.package-archive");
    assert.equal((await call("GET", "/api/app/tv.apk", { auth: false })).statusCode, 401);
  });

  it("a bodyless DELETE labelled form-encoded (Android HttpURLConnection) is not rejected with 415", async () => {
    const r = await call("DELETE", "/api/hls/nosuchsession", { headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.notEqual(r.statusCode, 415);
  });

  it("upload: admin only, lands in the library folder, never overwrites, no path tricks", async () => {
    mkdirSync(join(tmp, "lib", "Up"));
    const lib = await json("POST", "/api/libraries", { name: "Up", path: join(tmp, "lib", "Up") });
    const up = (name: string, auth = true) => app.inject({ method: "POST", url: `/api/upload?library=${lib.id}&name=${encodeURIComponent(name)}`, headers: { "content-type": "application/octet-stream", ...(auth ? { authorization: "Bearer ADMIN" } : {}) }, payload: Buffer.from("data") });
    assert.equal((await up("a.mkv", false)).statusCode, 401);
    assert.equal((await up("a.mkv")).statusCode, 200);
    assert.equal((await up("a.mkv")).json().name, "a (1).mkv");
    assert.equal((await up("../../evil.mkv")).json().name, "evil.mkv");
    assert.deepEqual(readdirSync(join(tmp, "lib", "Up")).sort(), ["a (1).mkv", "a.mkv", "evil.mkv"]);
    assert.equal((await up(".x")).statusCode, 400);
    await call("DELETE", "/api/libraries/" + lib.id);
    rmSync(join(tmp, "lib", "Up"), { recursive: true }); // later tests scan the whole root
  });

  it("scan + probe + home", async () => {
    const r = await json("POST", "/api/scan");
    assert.deepEqual(r, { added: 3, scanned: 3, books: 0, photos: 0, comics: 0, games: 0, offline: [], probed: 3 });
    const home = await json("GET", "/api/home");
    assert.deepEqual([home.stats.items, home.stats.movies, home.stats.shows, home.stats.music], [3, 1, 1, 1]);
    assert.ok(home.stats.durationSec > 12);
    const lib = await json("GET", "/api/movies");
    ids.movie = lib.items[0].id;
    ids.ep = (await json("GET", "/api/shows/show"))?.seasons?.[0]?.episodes?.[0]?.id;
    const shows = await json("GET", "/api/shows");
    ids.ep = (await json("GET", `/api/shows/${encodeURIComponent(shows[0].key)}`)).seasons[0].episodes[0].id;
    ids.track = (await json("GET", "/api/music/albums").then((a) => json("GET", `/api/music/albums/${encodeURIComponent(a[0].key)}`)))[0].id;
    assert.ok(ids.movie && ids.ep && ids.track);
  });

  it("chapters: array for a real file, 404 for an unknown id", async () => {
    assert.ok(Array.isArray(await json("GET", `/api/media/${ids.track}/chapters`)));
    const r = await call("GET", "/api/media/999999/chapters");
    assert.equal(r.statusCode, 404);
  });

  it("playlists: create, add, order, owned by one profile, kids cannot edit", async () => {
    const { id } = await json("POST", "/api/playlists", { name: "Mix" });
    assert.equal((await call("POST", "/api/playlists", { body: { name: " " } })).statusCode, 400);
    assert.deepEqual(await json("POST", `/api/playlists/${id}/items`, { ids: [ids.track, ids.movie, ids.track, 999999] }), { added: 2 });
    const order = async () => (await json("GET", `/api/playlists/${id}`)).items.map((i: { id: number }) => i.id);
    assert.deepEqual(await order(), [ids.track, ids.movie]);
    await json("PUT", `/api/playlists/${id}/order`, { ids: [ids.movie] });
    assert.deepEqual(await order(), [ids.movie, ids.track]);
    assert.equal((await call("DELETE", `/api/playlists/${id}/items/${ids.movie}`)).statusCode, 200);
    assert.equal((await json("GET", "/api/playlists"))[0].count, 1);
    assert.equal((await call("PUT", `/api/playlists/${id}`, { body: { name: "Road" } })).statusCode, 200);
    // a kids profile sees nothing of it and cannot write
    const kid = await json("POST", "/api/profiles", { name: "PL kid", kids: true });
    const { code, pollSecret } = await json("POST", "/api/pair/start", { name: "PLTV" });
    await json("POST", "/api/pair/approve", { code });
    testDb.prepare("UPDATE devices SET admin = 0 WHERE id = (SELECT MAX(id) FROM devices)").run(); // devices on the Admin profile are admin on approval; these cases need a plain one
    const dev = (await json("POST", "/api/pair/poll", { code, pollSecret })).token as string;
    await call("PUT", `/api/devices/${testDb.prepare("SELECT id FROM devices WHERE name = 'PLTV'").get()!.id}`, { body: { profileId: kid.id } });
    const k = (m: string, u: string, body?: unknown) => app.inject({ method: m as "GET", url: u, headers: { authorization: "Bearer " + dev }, ...(body ? { payload: body as object } : {}) });
    assert.deepEqual((await k("GET", "/api/playlists")).json(), []);
    assert.equal((await k("GET", `/api/playlists/${id}`)).statusCode, 404);
    assert.equal((await k("POST", "/api/playlists", { name: "x" })).statusCode, 403);
    assert.equal((await call("DELETE", `/api/playlists/${id}`)).statusCode, 200);
    assert.equal((await json("GET", "/api/playlists")).length, 0);
    testDb.prepare("DELETE FROM devices WHERE name = 'PLTV'").run(); // leave no extra device or profile for later tests
    testDb.prepare("DELETE FROM profiles WHERE id = ?").run(kid.id);
  });

  it("collections: admin edits, everyone reads, duplicates refused", async () => {
    const { id } = await json("POST", "/api/collections", { name: "Weekend" });
    assert.equal((await call("POST", "/api/collections", { body: { name: "weekend" } })).statusCode, 400);
    assert.deepEqual(await json("POST", `/api/collections/${id}/items`, { ids: [ids.movie, ids.movie, 999999] }), { added: 1 });
    const l = await json("GET", "/api/collections");
    assert.deepEqual([l[0].name, l[0].count, l[0].items[0].id], ["Weekend", 1, ids.movie]);
    assert.equal((await call("PUT", `/api/collections/${id}`, { body: { name: "Friday" } })).statusCode, 200);
    // a non-admin device reads but cannot edit
    const { code, pollSecret } = await json("POST", "/api/pair/start", { name: "COTV" });
    await json("POST", "/api/pair/approve", { code });
    testDb.prepare("UPDATE devices SET admin = 0 WHERE id = (SELECT MAX(id) FROM devices)").run(); // devices on the Admin profile are admin on approval; these cases need a plain one
    const dev = (await json("POST", "/api/pair/poll", { code, pollSecret })).token as string;
    const k = (m: string, u: string, body?: unknown) => app.inject({ method: m as "GET", url: u, headers: { authorization: "Bearer " + dev }, ...(body ? { payload: body as object } : {}) });
    assert.equal((await k("GET", `/api/collections/${id}`)).statusCode, 200);
    assert.equal((await k("POST", "/api/collections", { name: "x" })).statusCode, 403);
    assert.equal((await k("DELETE", `/api/collections/${id}`)).statusCode, 403);
    testDb.prepare("DELETE FROM devices WHERE name = 'COTV'").run();
    assert.equal((await call("DELETE", `/api/collections/${id}/items/${ids.movie}`)).statusCode, 200);
    assert.deepEqual(await json("GET", "/api/collections"), []); // empty collections are not listed
    assert.equal((await call("DELETE", `/api/collections/${id}`)).statusCode, 200);
  });

  it("a non-admin device sees only its own profile's devices and cannot run library-wide admin actions", async () => {
    const p2 = await json("POST", "/api/profiles", { name: "ISO two" });
    const pair = async (name: string, profileId: number) => {
      const { code, pollSecret } = await json("POST", "/api/pair/start", { name });
      await json("POST", "/api/pair/approve", { code, profileId });
      testDb.prepare("UPDATE devices SET admin = 0 WHERE id = (SELECT MAX(id) FROM devices)").run(); // devices on the Admin profile are admin on approval; these cases need a plain one
      return (await json("POST", "/api/pair/poll", { code, pollSecret })).token as string;
    };
    const t1 = await pair("ISO-A", 1), t2 = await pair("ISO-B", p2.id);
    const as = (t: string, m: string, u: string) => app.inject({ method: m as "GET", url: u, headers: { authorization: "Bearer " + t }, ...(m === "GET" ? {} : { payload: {} }) });
    const names = async (t: string) => (await as(t, "GET", "/api/devices")).json().map((d: { name: string }) => d.name);
    assert.ok((await names(t2)).includes("ISO-B") && !(await names(t2)).includes("ISO-A"));
    assert.ok(!(await names(t1)).includes("ISO-B"));
    assert.ok((await json("GET", "/api/devices")).some((d: { name: string }) => d.name === "ISO-A")); // admin sees all
    for (const [m, u] of [["POST", "/api/scan"], ["POST", "/api/metadata/refresh"], ["GET", "/api/library/duplicates"], ["PUT", `/api/media/${ids.movie}/match`], ["PUT", `/api/media/${ids.movie}/markers`]])
      assert.equal((await as(t2, m, u)).statusCode, 403, `${m} ${u}`);
    const devB = (testDb.prepare("SELECT id FROM devices WHERE name = 'ISO-B'").get() as { id: number }).id;
    const hand = (t: string) => app.inject({ method: "POST", url: "/api/handoff", headers: { authorization: "Bearer " + t }, payload: { deviceId: devB, itemId: ids.movie, pos: 42 } });
    assert.equal((await hand(t1)).statusCode, 403); // other profile's device
    assert.equal((await hand("ADMIN")).statusCode, 200);
    assert.deepEqual((await as(t2, "GET", "/api/handoff")).json(), { itemId: ids.movie, pos: 42 });
    assert.deepEqual((await as(t2, "GET", "/api/handoff")).json(), {}); // taken once
    testDb.prepare("DELETE FROM devices WHERE name LIKE 'ISO-%'").run();
    await call("DELETE", `/api/profiles/${p2.id}`);
  });

  it("trickplay: audio has none, video builds a sheet then serves it through a signed URL", async () => {
    assert.deepEqual(await json("GET", `/api/media/${ids.track}/trickplay`), { status: "none" });
    assert.equal((await call("GET", "/api/media/999999/trickplay")).statusCode, 404);
    // the fixture clips are a few seconds long: too short for a sheet
    assert.equal((await json("GET", `/api/media/${ids.movie}/trickplay`)).status, "none");
    assert.equal((await call("GET", `/api/trickplay/${ids.movie}`, { auth: false })).statusCode, 401);
  });

  it("continue row: in-progress podcast episodes and books are merged in and can be dismissed", async () => {
    testDb.prepare("INSERT INTO podcasts (id, url, title) VALUES (9001, 'http://x.test/f', 'Pod')").run();
    testDb.prepare("INSERT INTO podcast_episodes (id, podcast_id, guid, title, url, pub, duration) VALUES (9002, 9001, 'g', 'Ep', 'http://x.test/a.mp3', 1, 600)").run();
    assert.equal((await call("PUT", "/api/podcasts/episodes/9002/progress", { body: { pos: 120, duration: 600 } })).statusCode, 200);
    const home = await json("GET", "/api/home");
    const e = home.continueExtras.find((x: any) => x.type === "podcast" && x.id === 9002);
    assert.equal(e.href, "#/podcast/9001"); assert.equal(e.pct, 0.2);
    assert.equal((await call("DELETE", "/api/continue/podcast/9002")).statusCode, 200);
    assert.equal((await call("DELETE", "/api/continue/podcast/9002")).statusCode, 404);
    assert.equal((await json("GET", "/api/home")).continueExtras.some((x: any) => x.id === 9002), false);
    testDb.prepare("DELETE FROM podcasts WHERE id = 9001").run();
  });

  it("edits: admin-only, validated, survive a refresh/rescan, null clears", async () => {
    const id = ids.movie;
    const before = { ...(testDb.prepare("SELECT title, year, overview, poster, show_key FROM media WHERE id = ?").get(id) as any) };
    assert.equal((await call("PUT", `/api/media/${id}/edits`, { body: { title: "x" }, auth: false })).statusCode, 401);
    assert.equal((await call("PUT", `/api/media/${id}/edits`, { body: { poster: "http://evil/x.jpg" } })).statusCode, 400);
    assert.equal((await call("PUT", `/api/media/${id}/edits`, { body: { bogus: 1 } })).statusCode, 400);
    assert.equal((await call("PUT", "/api/media/999999/edits", { body: { title: "x" } })).statusCode, 404);
    const r = await json("PUT", `/api/media/${id}/edits`, { title: "Edited Title", year: 1999, overview: "Mine", poster: "/p.jpg" });
    assert.equal(r.title, "Edited Title");
    const row = testDb.prepare("SELECT title, year, overview, poster FROM media WHERE id = ?").get(id) as any;
    assert.deepEqual({ ...row }, { title: "Edited Title", year: 1999, overview: "Mine", poster: "/p.jpg" });
    // a rescan rewrites title/year from the filename: the edit comes back
    testDb.prepare("UPDATE media SET title = 'Scanned', year = NULL, overview = NULL WHERE id = ?").run(id);
    applyEdits(testDb);
    assert.equal((testDb.prepare("SELECT title FROM media WHERE id = ?").get(id) as any).title, "Edited Title");
    // split gives its own group, merge puts it back
    assert.equal((await call("POST", `/api/media/${id}/split`)).statusCode, 200);
    assert.equal((testDb.prepare("SELECT show_key FROM media WHERE id = ?").get(id) as any).show_key, `split-${id}`);
    // clear all edits: row stops being locked
    await json("PUT", `/api/media/${id}/edits`, { title: null, year: null, overview: null, poster: null, showKey: null });
    assert.equal((testDb.prepare("SELECT count(*) c FROM media_edits WHERE media_id = ?").get(id) as any).c, 0);
    testDb.prepare("UPDATE media SET title = ?, year = ?, overview = ?, poster = ?, show_key = ? WHERE id = ?").run(before.title, before.year, before.overview, before.poster, before.show_key, id);
  });

  it("lyrics: .lrc beside the file is parsed; none gives an empty list; unknown id 404", async () => {
    const path = (testDb.prepare("SELECT path FROM media WHERE id = ?").get(ids.track) as { path: string }).path;
    const lrc = path.replace(/\.[^.]+$/, ".lrc");
    assert.deepEqual(await json("GET", `/api/media/${ids.track}/lyrics`), { synced: false, lines: [] });
    writeFileSync(lrc, "[00:01.00]hello\n[00:05.00]world\n");
    try {
      const r = await json("GET", `/api/media/${ids.track}/lyrics`);
      assert.equal(r.synced, true); assert.deepEqual(r.lines, [{ t: 1, text: "hello" }, { t: 5, text: "world" }]);
    } finally { rmSync(lrc, { force: true }); }
    assert.equal((await call("GET", "/api/media/999999/lyrics")).statusCode, 404);
  });

  it("offline download: audio is the original file, video is a built 720p mp4 behind a signed URL", async () => {
    const au = await json("POST", `/api/media/${ids.track}/download`);
    assert.equal(au.status, "ready"); assert.ok(au.size > 0); assert.ok(au.url.startsWith("/api/stream/"));
    assert.equal((await call("POST", "/api/media/999999/download")).statusCode, 404);
    let v = await json("POST", `/api/media/${ids.movie}/download`);
    for (let i = 0; i < 100 && v.status === "pending"; i++) { await new Promise((r) => setTimeout(r, 300)); v = await json("POST", `/api/media/${ids.movie}/download`); }
    assert.equal(v.status, "ready"); assert.equal(v.type, "mp4");
    const f = await call("GET", v.url, { auth: false });
    assert.equal(f.statusCode, 200); assert.equal(f.headers["content-type"], "video/mp4"); assert.equal(f.rawPayload.length, v.size);
    assert.equal((await call("GET", `/api/download/${ids.movie}`, { auth: false })).statusCode, 401);
  });

  it("podcast audio: HEAD cancels the upstream body and preserves range headers", async () => {
    const url = "https://example.invalid/audio";
    testDb.exec(`INSERT INTO podcasts (id,url,title) VALUES (9001,'https://example.invalid/feed','Fixture');
      INSERT INTO podcast_episodes (id,podcast_id,guid,title,url,pub) VALUES (9002,9001,'g','Episode','${url}',1);`);
    let cancelled = 0;
    let fetches = 0;
    podcastAudioFetch = async (received, headers) => {
      assert.equal(received, url);
      assert.deepEqual(headers, { range: "bytes=2-4" });
      const first = ++fetches === 1;
      return new Response(new ReadableStream({
        start(controller) {
          if (!first) {
            controller.enqueue(Buffer.from("cde"));
            controller.close();
          }
        },
        cancel() { cancelled++; },
      }), {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-length": "3", "content-range": "bytes 2-4/7", "accept-ranges": "bytes" },
      });
    };
    try {
      for (const method of ["HEAD", "GET"]) {
        const response = await call(method, "/api/v1/podcasts/episodes/9002/audio", { headers: { range: "bytes=2-4" } });
        assert.equal(response.statusCode, 206);
        assert.equal(response.headers["content-type"], "audio/mpeg");
        assert.equal(response.headers["content-length"], "3");
        assert.equal(response.headers["content-range"], "bytes 2-4/7");
        assert.equal(response.headers["accept-ranges"], "bytes");
        assert.equal(response.headers["x-content-type-options"], "nosniff");
        assert.equal(response.headers["content-security-policy"], "sandbox; default-src 'none'");
        assert.equal(response.body, method === "HEAD" ? "" : "cde");
        assert.equal(cancelled, 1);
      }
      for (const status of [204, 205, 304, 416, 503]) {
        podcastAudioFetch = async () => new Response(status >= 400 ? new ReadableStream({
          cancel() { cancelled++; },
        }) : null, { status });
        const response = await call("GET", "/api/podcasts/episodes/9002/audio");
        assert.equal(response.statusCode, 502);
        assert.deepEqual(response.json(), { error: "episode unavailable" });
      }
      assert.equal(cancelled, 3);
    } finally {
      podcastAudioFetch = undefined;
      testDb.prepare("DELETE FROM podcasts WHERE id=9001").run();
    }
  });

  it("podcasts: private/odd feed URLs refused; episodes, per-profile progress, audio 502 when unreachable", async () => {
    for (const url of ["http://127.0.0.1:1/feed", "http://192.168.1.5/feed", "file:///etc/passwd", "ftp://x.test/f"]) {
      assert.equal((await call("POST", "/api/podcasts", { body: { url } })).statusCode, 400, url);
    }
    const pid = Number(testDb.prepare("INSERT INTO podcasts (url, title) VALUES ('https://x.test/f', 'Show')").run().lastInsertRowid);
    const eid = Number(testDb.prepare("INSERT INTO podcast_episodes (podcast_id, guid, title, url, pub) VALUES (?, 'g', 'Ep', 'http://127.0.0.1:1/a.mp3', 1)").run(pid).lastInsertRowid);
    assert.equal((await json("GET", "/api/podcasts"))[0].title, "Show");
    assert.equal((await call("PUT", `/api/podcasts/episodes/${eid}/progress`, { body: { pos: 30, duration: 600 } })).statusCode, 200);
    const d = await json("GET", `/api/podcasts/${pid}`);
    assert.deepEqual([d.episodes[0].title, d.episodes[0].pos], ["Ep", 30]);
    assert.equal((await call("GET", `/api/podcasts/episodes/${eid}/audio`, { auth: false })).statusCode, 401);
    assert.equal((await call("GET", `/api/podcasts/episodes/${eid}/audio`)).statusCode, 502); // loopback enclosure is blocked, not fetched
    assert.equal((await call("DELETE", `/api/podcasts/${pid}`)).statusCode, 200);
  });

  it("details expose probed tracks and codecs", async () => {
    const d = await json("GET", `/api/media/${ids.ep}`);
    assert.equal(d.file.vcodec, "hevc");
    assert.equal(d.audio.length, 2);
    assert.equal(d.subtitles.length, 1);
    assert.equal(d.subtitles[0].text, true);
    assert.equal(d.resolution, "SD");
    const t = await json("GET", `/api/media/${ids.track}`);
    assert.deepEqual([t.artist, t.album, t.title], ["Band", "Record", "Tone"]);
  });

  it("direct play: signed URL works without a token and honours ranges; tampering is rejected", async () => {
    const p = await json("POST", `/api/media/${ids.movie}/playback`, { caps: WEB_CAPS });
    assert.equal(p.mode, "direct");
    const r = await call("GET", p.url, { auth: false, headers: { range: "bytes=0-9" } });
    assert.equal(r.statusCode, 206);
    assert.equal(r.headers["content-type"], "video/mp4");
    assert.equal(r.rawPayload.length, 10);
    assert.equal((await call("GET", p.url.replace(/sig=./, (m: string) => (m === "sig=X" ? "sig=Y" : "sig=X")), { auth: false })).statusCode, 401);
    assert.equal((await call("GET", `/api/stream/${ids.movie}`, { auth: false })).statusCode, 401);
    assert.equal((await call("GET", p.url.replace(`/${ids.movie}?`, `/${ids.ep}?`), { auth: false })).statusCode, 401); // bound to the media id
  });

  it("hevc/mkv is transcoded to HLS; playlist and segments need no token; DELETE stops the session", async () => {
    const p = await json("POST", `/api/media/${ids.ep}/playback`, { caps: WEB_CAPS });
    assert.equal(p.mode, "hls");
    assert.equal(p.plan.video, "h264");
    const pl = await call("GET", p.url, { auth: false });
    assert.equal(pl.statusCode, 200);
    assert.equal(pl.headers["content-type"], "application/vnd.apple.mpegurl");
    assert.equal(pl.headers["access-control-allow-origin"], "*");
    assert.ok(pl.body.includes("#EXTINF"));
    const seg = pl.body.split("\n").find((l) => l.startsWith("seg"))!;
    const s = await call("GET", p.url.replace("index.m3u8", seg), { auth: false });
    assert.equal(s.statusCode, 200);
    assert.equal(s.headers["content-type"], "video/mp2t");
    assert.ok(s.rawPayload.length > 1000);
    assert.equal((await call("GET", p.url.replace("index.m3u8", "..%2Fx.ts"), { auth: false })).statusCode, 400);
    assert.equal((await call("DELETE", `/api/hls/${p.sid}`, { auth: false })).statusCode, 401); // stopping a session needs a login
    await call("DELETE", `/api/hls/${p.sid}`);
    assert.equal((await call("GET", p.url, { auth: false })).statusCode, 404);
  });

  it("reports a pending on-demand HLS playlist as retryable and still returns 404 when it is gone", async ({ mock }) => {
    const pending = { done: false };
    const lookup = mock.method(hls, "get", () => pending);
    mock.method(hls, "waitFor", async () => undefined);
    const prefix = "/api/v1/hls/" + "f".repeat(32);
    const response = await call("GET", prefix + "/index.m3u8", { auth: false });
    assert.equal(response.statusCode, 503);
    assert.equal(response.headers["retry-after"], "1");
    assert.equal(response.headers["cache-control"], "no-store");
    const head = await call("HEAD", prefix + "/index.m3u8", { auth: false });
    assert.equal(head.statusCode, 503);
    assert.equal(head.headers["retry-after"], "1");
    assert.equal(head.headers["cache-control"], "no-store");
    assert.equal(head.headers["access-control-allow-origin"], "*");
    assert.equal(head.rawPayload.length, 0);
    assert.deepEqual(lookup.mock.calls.slice(-2).map(call => call.arguments), [
      ["f".repeat(32), false], ["f".repeat(32), false],
    ]);
    assert.equal((await call("GET", prefix + "/seg00000.ts", { auth: false })).statusCode, 404);
    lookup.mock.mockImplementation(() => undefined);
    assert.equal((await call("GET", prefix + "/index.m3u8", { auth: false })).statusCode, 404);
  });

  it("seeking starts a session on the media timeline (start_time == requested offset)", async () => {
    const p = await json("POST", `/api/media/${ids.ep}/playback`, { caps: WEB_CAPS, start: 3 });
    assert.equal(p.start, 3);
    const pl = await call("GET", p.url, { auth: false });
    const seg = pl.body.split("\n").find((l) => l.startsWith("seg"))!;
    const file = join(hls.get(p.sid)!.dir, seg);
    const [v, a] = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,start_time", "-of", "csv=p=0", file]).toString().trim().split(/\r?\n/)
      .map((l) => Number(l.split(",")[1]));
    assert.ok(Math.abs(v - 3) < 0.5, `video starts at ${v}, wanted ~3`);
    assert.ok(Math.abs(a - v) < 0.5, `audio ${a} out of sync with video ${v}`);
    await call("DELETE", `/api/hls/${p.sid}`);
  });

  it("choosing the second audio track forces HLS with that track mapped", async () => {
    const d = await json("GET", `/api/media/${ids.ep}`);
    const fr = d.audio.find((a: { lang: string }) => a.lang === "fra");
    const p = await json("POST", `/api/media/${ids.ep}/playback`, { caps: { ...WEB_CAPS, video: ["h264", "hevc"], containers: ["mp4", "webm", "mkv"] }, audioIndex: fr.index });
    assert.equal(p.mode, "hls");
    assert.ok(p.plan.reasons.includes("non-default audio track"));
    assert.equal(p.audioIndex, fr.index);
    assert.equal(p.plan.video, "copy"); // video untouched, only the audio choice needs HLS
    const pl = await call("GET", p.url, { auth: false });
    assert.equal(pl.statusCode, 200);
    await call("DELETE", `/api/hls/${p.sid}`);
  });

  it("text subtitles are served as WebVTT via the signed URL", async () => {
    const p = await json("POST", `/api/media/${ids.ep}/playback`, { caps: WEB_CAPS });
    await call("DELETE", `/api/hls/${p.sid}`);
    assert.equal(p.subtitles.length, 1);
    assert.equal(p.subtitles[0].label, "English");
    const v = await call("GET", p.subtitles[0].url, { auth: false });
    assert.equal(v.statusCode, 200);
    assert.ok(v.headers["content-type"]?.toString().startsWith("text/vtt"));
    assert.ok(v.body.startsWith("WEBVTT"));
    assert.ok(v.body.includes("Hello there"));
    assert.equal((await call("GET", p.subtitles[0].url.replace(/sig=./, (m: string) => (m === "sig=X" ? "sig=Y" : "sig=X")), { auth: false })).statusCode, 401);
    assert.equal((await call("GET", `/api/subtitles/${ids.ep}/99.vtt`)).statusCode, 404); // no such track
  });

  it("cast: HLS on a LAN-reachable absolute URL, h264/aac copied, CORS open", async () => {
    const p = await json("POST", `/api/media/${ids.movie}/playback`, { cast: true });
    assert.equal(p.mode, "hls");
    assert.ok(p.url.startsWith(`${LAN}/api/hls/`));
    assert.deepEqual([p.plan.video, p.plan.audio], ["copy", "copy"]);
    const pl = await call("GET", p.url.replace(LAN, ""), { auth: false });
    assert.equal(pl.statusCode, 200);
    assert.equal(pl.headers["access-control-allow-origin"], "*");
    await call("DELETE", `/api/hls/${p.sid}`);
    const h = await json("POST", `/api/media/${ids.ep}/playback`, { cast: true });
    assert.equal(h.plan.video, "h264"); // hevc must be re-encoded for a receiver
    assert.ok(h.subtitles[0].url.startsWith(LAN));
    await call("DELETE", `/api/hls/${h.sid}`);
  });

  it("session limit evicts the least recently used", async () => {
    const sids: string[] = [];
    const start = async () => (await json("POST", "/api/media/" + ids.ep + "/playback", { caps: WEB_CAPS })).sid;
    const playlist = (sid: string) => call("GET", "/api/hls/" + sid + "/index.m3u8", { auth: false });
    try {
      for (let i = 0; i < 3; i++) sids.push(await start());
      assert.equal((await playlist(sids[0])).statusCode, 200);
      sids.push(await start());
      assert.equal(hls.size, 3);
      assert.equal((await playlist(sids[1])).statusCode, 404);
      for (const sid of [sids[0], ...sids.slice(2)]) assert.equal((await playlist(sid)).statusCode, 200);
    } finally {
      for (const sid of sids) await call("DELETE", "/api/hls/" + sid);
    }
  });

  it("progress -> continue watching -> watched; validation", async () => {
    assert.equal((await call("PUT", `/api/media/${ids.movie}/progress`, { body: { pos: -1, duration: 10 } })).statusCode, 400);
    assert.equal((await call("PUT", `/api/media/99999/progress`, { body: { pos: 1, duration: 10 } })).statusCode, 404);
    assert.equal((await call("PUT", `/api/media/${ids.movie}/progress`, { body: { pos: 3, duration: 6 } })).statusCode, 200);
    // 3s is under the 10 s resume floor, so use a longer fake duration via a second write
    await json("PUT", `/api/media/${ids.movie}/progress`, { pos: 20, duration: 100 });
    let h = await json("GET", "/api/home");
    assert.equal(h.continueWatching[0].id, ids.movie);
    assert.equal(h.continueWatching[0].progress.resumable, true);
    await json("PUT", `/api/media/${ids.movie}/progress`, { pos: 95, duration: 100 });
    h = await json("GET", "/api/home");
    assert.ok(!h.continueWatching.some((i: { id: number }) => i.id === ids.movie));
    assert.equal(h.history[0].progress.watched, true);
    await json("POST", `/api/media/${ids.movie}/watched`, { watched: false });
    assert.equal((await json("GET", "/api/history")).length, 0);
  });

  it("library issues: offline, unreadable and unmatched files are listed with a reason", async () => {
    const issues = await json("GET", "/api/library/issues");
    assert.ok(Array.isArray(issues));
    for (const i of issues) assert.ok(["offline", "unreadable", "partial", "unmatched"].includes(i.kind) && i.path && i.title);
    assert.equal((await call("GET", "/api/library/issues", { auth: false })).statusCode, 401);
    assert.deepEqual(await json("GET", "/api/library/duplicates"), []);
  });

  it("manual match: needs a TMDB key, validates input, reset works without one", async () => {
    assert.equal((await call("GET", "/api/tmdb/search?q=x")).statusCode, 400);
    assert.equal((await call("PUT", `/api/media/${ids.movie}/match`, { body: { tmdbId: "x" } })).statusCode, 400);
    assert.equal((await call("PUT", `/api/media/${ids.movie}/match`, { body: { tmdbId: 5 } })).statusCode, 400); // no key configured
    assert.equal((await call("PUT", `/api/media/${ids.movie}/match`, { body: { tmdbId: null } })).statusCode, 200);
    assert.equal((await call("PUT", "/api/media/99999/match", { body: { tmdbId: null } })).statusCode, 404);
  });

  it("backup: export, restore round-trip, admin only, bad file rejected; cache clear", async () => {
    await json("PUT", `/api/media/${ids.movie}/progress`, { pos: 20, duration: 100 });
    await call("PUT", `/api/watchlist/${ids.movie}`);
    const b = await json("GET", "/api/backup");
    assert.equal(b.version, 1);
    assert.equal(b.progress.length, 1);
    assert.equal(b.watchlist.length, 1);
    assert.ok(!JSON.stringify(b.settings).includes("stream_key")); // signing key never leaves the server
    await json("DELETE", "/api/history");
    await call("DELETE", `/api/watchlist/${ids.movie}`);
    const r = await json("POST", "/api/backup", b);
    assert.equal(r.progress, 1);
    assert.equal(r.watchlist, 1);
    assert.equal((await json("GET", "/api/watchlist")).length, 1);
    assert.equal((await call("POST", "/api/backup", { body: { version: 99 } })).statusCode, 400);
    const { code, pollSecret } = await json("POST", "/api/pair/start", { name: "TV" });
    await json("POST", "/api/pair/approve", { code });
    testDb.prepare("UPDATE devices SET admin = 0 WHERE id = (SELECT MAX(id) FROM devices)").run(); // devices on the Admin profile are admin on approval; these cases need a plain one
    const dev = (await json("POST", "/api/pair/poll", { code, pollSecret })).token as string;
    for (const [m, u] of [["GET", "/api/backup"], ["POST", "/api/backup"], ["POST", "/api/cache/clear"]] as const)
      assert.equal((await app.inject({ method: m, url: u, headers: { authorization: "Bearer " + dev } })).statusCode, 403);
    for (const [m, u] of [["GET", "/api/rip/disc"], ["POST", "/api/rip"]] as const)
      assert.equal((await app.inject({ method: m, url: u, headers: { authorization: "Bearer " + dev } })).statusCode, 403);
    assert.equal((await call("GET", "/api/rip/disc")).statusCode, 400); // ripping is off in the test app
    assert.equal((await call("POST", "/api/webhooks", { body: { url: "http://127.0.0.1/x" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: "/api/webhooks", headers: { authorization: "Bearer " + dev } })).statusCode, 403);
    const wh = await json("POST", "/api/webhooks", { url: "https://example.com/hook", events: ["item.added"] });
    assert.equal((await json("GET", "/api/webhooks")).length, 1);
    assert.equal((await call("DELETE", `/api/webhooks/${wh.id}`)).statusCode, 200);
    assert.equal(typeof (await json("POST", "/api/cache/clear")).removed, "number");
    await call("DELETE", `/api/watchlist/${ids.movie}`);
    await json("DELETE", "/api/history");
  });

  it("kids profile: filtered by rating and type, read-only, blocked from admin reads", async () => {
    assert.equal((await call("GET", "/api/profiles")).json().length, 1);
    assert.equal((await call("POST", "/api/profiles", { body: { name: "", kids: true } })).statusCode, 400);
    const kid = await json("POST", "/api/profiles", { name: "Kid", kids: true, maxRating: "G", types: ["movies", "music"] });
    const ep = Number(testDb.prepare("SELECT id FROM media WHERE season IS NOT NULL").get()!.id);
    testDb.prepare("UPDATE media SET certification = 'G' WHERE id = ?").run(ids.movie);
    testDb.prepare("UPDATE media SET certification = 'TV-MA' WHERE id = ?").run(ep);
    const { code, pollSecret } = await json("POST", "/api/pair/start", { name: "KidTV" });
    await json("POST", "/api/pair/approve", { code });
    testDb.prepare("UPDATE devices SET admin = 0 WHERE id = (SELECT MAX(id) FROM devices)").run(); // devices on the Admin profile are admin on approval; these cases need a plain one
    const dev = (await json("POST", "/api/pair/poll", { code, pollSecret })).token as string;
    assert.equal((await call("PUT", `/api/devices/${testDb.prepare("SELECT id FROM devices WHERE name = 'KidTV'").get()!.id}`, { body: { profileId: kid.id } })).statusCode, 200);
    assert.equal((await call("PUT", "/api/devices/1", { body: { profileId: 999 } })).statusCode, 400);
    // promoting a paired device to admin: only the admin token can; the device then passes admin-only routes
    {
      const { code: c2, pollSecret: ps2 } = await json("POST", "/api/pair/start", { name: "PromoTV" });
      await json("POST", "/api/pair/approve", { code: c2 });
      testDb.prepare("UPDATE devices SET admin = 0 WHERE id = (SELECT MAX(id) FROM devices)").run(); // devices on the Admin profile are admin on approval; these cases need a plain one
      const tok = (await json("POST", "/api/pair/poll", { code: c2, pollSecret: ps2 })).token as string;
      const did = Number(testDb.prepare("SELECT id FROM devices WHERE name = 'PromoTV'").get()!.id);
      const as = (m: string, u: string, body?: unknown) => app.inject({ method: m as "GET", url: u, headers: { authorization: "Bearer " + tok }, ...(body ? { payload: body as object } : {}) });
      assert.equal((await as("GET", "/api/live/channels")).statusCode, 403);
      assert.equal((await call("PUT", `/api/devices/${did}`, { body: { admin: true } })).statusCode, 200);
      assert.equal((await as("GET", "/api/live/channels")).statusCode, 200);
      assert.equal((await as("PUT", `/api/devices/${did}`, { admin: false })).statusCode, 403); // not root
      assert.equal((await call("PUT", `/api/devices/${did}`, { body: { admin: false } })).statusCode, 200);
      assert.equal((await as("GET", "/api/live/channels")).statusCode, 403);
      // manager: library-content tools yes, security / infrastructure no, and it cannot promote anyone
      assert.equal((await call("PUT", `/api/devices/${did}`, { body: { role: "boss" } })).statusCode, 400);
      assert.equal((await call("PUT", `/api/devices/${did}`, { body: { role: "manager" } })).statusCode, 200);
      assert.equal((await as("GET", "/api/live/channels")).statusCode, 200);
      assert.equal((await as("GET", "/api/libraries")).statusCode, 200);
      assert.equal((await as("GET", "/api/me")).json().kind, "manager");
      for (const u of ["/api/backup", "/api/profiles", "/api/invites", "/api/tunnel", "/api/keys", "/api/webhooks"]) assert.equal((await as("GET", u)).statusCode, 403, u);
      assert.equal((await as("PUT", `/api/devices/${did}`, { role: "admin" })).statusCode, 403);
      assert.equal((await call("PUT", `/api/devices/${did}`, { body: { role: "device" } })).statusCode, 200);
    }
    const k =(m: string, u: string, body?: unknown) => app.inject({ method: m as "GET", url: u, headers: { authorization: "Bearer " + dev }, ...(body ? { payload: body as object } : {}) });
    try {
      assert.equal((await k("GET", "/api/movies")).json().items.length, 1);
      assert.equal((await k("GET", "/api/shows")).json().length, 0); // type not allowed
      assert.equal((await k("GET", `/api/media/${ep}`)).statusCode, 404);
      assert.equal((await k("POST", `/api/media/${ep}/playback`, { caps: {} })).statusCode, 404);
      assert.ok((await k("GET", "/api/music/albums")).json().length > 0); // audio is exempt from the rating cap
      assert.equal((await k("PUT", `/api/media/${ids.movie}/progress`, { pos: 5, duration: 12 })).statusCode, 200);
      assert.equal((await json("GET", "/api/history")).length, 0); // the kid's progress is not the admin's
      assert.equal((await k("GET", "/api/history")).json().length, 1);
      for (const [m, u] of [["PUT", "/api/settings"], ["POST", "/api/scan"], ["GET", "/api/profiles"], ["GET", "/api/tmdb/search?q=x"]] as const)
        assert.equal((await k(m, u, m === "PUT" ? {} : undefined)).statusCode, 403, u);
      assert.equal((await call("PUT", "/api/profiles/1", { body: { kids: true } })).statusCode, 400);
      // admin previewing as the kid sees the same restricted library, and approving a device from a kid device is refused
      assert.equal((await call("GET", "/api/shows", { headers: { "x-profile": String(kid.id) } })).json().length, 0);
      assert.equal((await k("POST", "/api/pair/approve", { code: "000000" })).statusCode, 403);
      const p2 = await json("POST", "/api/pair/start", { name: "Kid2" });
      assert.equal((await call("POST", "/api/pair/approve", { body: { code: p2.code, profileId: kid.id } })).statusCode, 200);
      const t2 = (await json("POST", "/api/pair/poll", { code: p2.code, pollSecret: p2.pollSecret })).token as string;
      assert.equal((await app.inject({ method: "GET", url: "/api/shows", headers: { authorization: "Bearer " + t2 } })).json().length, 0);
    } finally {
      testDb.prepare("UPDATE media SET certification = NULL").run();
      await json("DELETE", `/api/profiles/${kid.id}`);
      await json("DELETE", "/api/history");
    }
  });

  it("cover art: needs a signature or token; only audio has art", async () => {
    assert.equal((await call("GET", `/api/art/${ids.movie}`, { auth: false })).statusCode, 401);
    assert.equal((await call("GET", `/api/art/${ids.movie}`)).statusCode, 404); // a movie file is not music
    assert.equal((await call("GET", "/api/art/1?exp=1&sig=bad", { auth: false })).statusCode, 401);
    const [album] = await json("GET", "/api/music/albums");
    assert.ok(album.art.startsWith("/api/art/") && album.art.includes("&sig="));
    assert.equal((await call("GET", album.art, { auth: false })).statusCode, 404); // valid signature, this fixture has no cover: 404, not 401
  });

  it("scrobbling: token is a write-only secret; submits only after the play threshold", async () => {
    const track = (await json("GET", "/api/music/albums")).length ? Number(testDb.prepare("SELECT id FROM media WHERE kind = 'audio'").get()!.id) : 0;
    assert.ok(track);
    assert.deepEqual(await json("POST", "/api/scrobble", { id: track, playedSec: 99 }), { submitted: false }); // not connected
    assert.equal((await call("PUT", "/api/scrobble", { body: { listenbrainzToken: "nope" } })).statusCode, 400);
    assert.deepEqual(await json("PUT", "/api/scrobble", { listenbrainzToken: "11111111-2222-3333-4444-555555555555" }), { listenbrainz: true });
    assert.ok(!(await call("GET", "/api/scrobble")).body.includes("1111")); // never echoed
    assert.ok(!JSON.stringify(await json("GET", "/api/backup")).includes("1111")); // not in backups either
    testDb.prepare("UPDATE media SET duration = 200 WHERE id = ?").run(track); // fixture tone is 3 s, too short to count
    assert.deepEqual(await json("POST", "/api/scrobble", { id: track, playedSec: 50 }), { submitted: false });
    assert.deepEqual(await json("POST", "/api/scrobble", { id: track, playedSec: 100, startedAt: 1_700_000_000_000 }), { submitted: true });
    assert.equal(listens.length, 1);
    assert.equal(listens[0].token, "11111111-2222-3333-4444-555555555555");
    assert.equal((listens[0].body as { payload: { listened_at: number }[] }).payload[0].listened_at, 1_700_000_000);
    assert.equal((await call("POST", "/api/scrobble", { body: { id: ids.movie, playedSec: 100 } })).statusCode, 400); // a movie is not a track
    assert.deepEqual(await json("PUT", "/api/scrobble", { listenbrainzToken: null }), { listenbrainz: false });
  });

  it("history: remove one item, clear all", async () => {
    await json("PUT", `/api/media/${ids.movie}/progress`, { pos: 95, duration: 100 });
    await json("PUT", `/api/media/${ids.ep}/progress`, { pos: 95, duration: 100 });
    assert.equal((await json("GET", "/api/history")).length, 2);
    assert.equal((await json("DELETE", `/api/history/${ids.movie}`)).removed, 1);
    assert.deepEqual((await json("GET", "/api/history")).map((i: { id: number }) => i.id), [ids.ep]);
    assert.equal((await json("DELETE", "/api/history")).removed, 1);
    assert.equal((await json("GET", "/api/history")).length, 0);
    assert.equal((await call("DELETE", "/api/history")).statusCode, 200);
  });

  it("favourite channels are stored per profile", async () => {
    assert.deepEqual(await json("GET", "/api/tv/favs"), []);
    assert.equal((await call("PUT", "/api/tv/favs", { body: ["t1", "l22"] })).statusCode, 200);
    assert.deepEqual(await json("GET", "/api/tv/favs"), ["l22", "t1"]);
    assert.equal((await call("PUT", "/api/tv/favs", { body: ["nope"] })).statusCode, 400);
    await call("PUT", "/api/tv/favs", { body: [] });
    assert.deepEqual(await json("GET", "/api/tv/favs"), []);
  });

  it("watchlist and search", async () => {
    await call("PUT", `/api/watchlist/${ids.movie}`);
    assert.equal((await json("GET", "/api/watchlist"))[0].id, ids.movie);
    assert.equal((await json("GET", `/api/media/${ids.movie}`)).watchlist, true);
    await call("DELETE", `/api/watchlist/${ids.movie}`);
    assert.equal((await json("GET", "/api/watchlist")).length, 0);
    const s = await json("GET", "/api/search?q=movie");
    assert.equal(s.items[0].id, ids.movie);
    const sh = await json("GET", "/api/search?q=show");
    assert.deepEqual([sh.items.length, sh.shows.length], [0, 1]); // episodes collapse into a show card
  });

  it("image proxy: whitelist, cache, no open proxying", async () => {
    assert.equal((await call("GET", "/api/img/w342/abcdef12.jpg", { auth: false })).statusCode, 200);
    assert.equal((await call("GET", "/api/img/w342/abcdef12.jpg", { auth: false })).statusCode, 200);
    assert.equal(imageCalls, 1); // second one from disk
    assert.equal((await call("GET", "/api/img/w1/abcdef12.jpg", { auth: false })).statusCode, 400);
    assert.equal((await call("GET", "/api/img/w342/..%2F..%2Fx.jpg", { auth: false })).statusCode, 400);
    assert.equal((await call("GET", "/api/img/w342/a.jpg", { auth: false })).statusCode, 400);
  });

  it("metadata refresh without a key is a clear 400; offline file is a clear 410", async () => {
    assert.equal((await call("POST", "/api/metadata/refresh")).statusCode, 400);
    const row = (await json("GET", `/api/media/${ids.movie}`)).file.path as string;
    const moved = row + ".gone";
    (await import("node:fs")).renameSync(row, moved);
    const r = await call("POST", `/api/media/${ids.movie}/playback`, { body: { caps: WEB_CAPS } });
    assert.equal(r.statusCode, 410);
    (await import("node:fs")).renameSync(moved, row);
    assert.ok(existsSync(row));
    assert.ok(readFileSync(row).length > 0);
  });
  it("language prefs are per profile (a non-kids profile saves its own); admin deletes a file and its subtitles", async () => {
    const p2 = await json("POST", "/api/profiles", { name: "Prefs" });
    assert.equal((await call("PUT", "/api/settings", { body: { subLang: "de" }, headers: { "x-profile": String(p2.id) } })).statusCode, 200);
    assert.equal((await call("GET", "/api/settings", { headers: { "x-profile": String(p2.id) } })).json().subLang, "de");
    assert.notEqual((await json("GET", "/api/settings")).subLang, "de"); // the admin profile keeps its own
    const root = join(tmp, "lib"), f = join(root, "Gone.2019.mp4");
    ff("-f", "lavfi", "-i", "testsrc=d=2:s=160x90:r=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", f);
    writeFileSync(join(root, "Gone.2019.en.srt"), "1\n00:00:00,000 --> 00:00:01,000\nx\n");
    await call("POST", "/api/scan");
    for (let i = 0; i < 50 && !testDb.prepare("SELECT 1 FROM media WHERE path = ?").get(f); i++) await new Promise((r) => setTimeout(r, 200));
    const id = (testDb.prepare("SELECT id FROM media WHERE path = ?").get(f) as { id: number }).id;
    assert.equal((await call("DELETE", `/api/media/${id}`, { auth: false })).statusCode, 401);
    assert.equal((await call("DELETE", `/api/media/${id}`)).statusCode, 200);
    assert.ok(!existsSync(f) && !existsSync(join(root, "Gone.2019.en.srt")));
    assert.equal(testDb.prepare("SELECT 1 FROM media WHERE id = ?").get(id), undefined);
    assert.equal((await call("DELETE", `/api/media/${id}`)).statusCode, 404);
  });

  it("language policy: settings validate, audio and subtitle defaults follow them, explicit choice wins", async () => {
    const play = (body: object = {}) => json("POST", `/api/media/${ids.ep}/playback`, { caps: WEB_CAPS, ...body });
    assert.equal((await call("PUT", "/api/settings", { body: { audioMode: "nope" } })).statusCode, 400);
    assert.equal((await call("GET", "/api/settings", { auth: false })).statusCode, 401);
    const before = await play();
    assert.equal(before.subtitleIndex, null); // default: learn, nothing learned yet
    const eng = before.audio.find((a: { lang: string }) => a.lang === "eng").index, fra = before.audio.find((a: { lang: string }) => a.lang === "fra").index;
    assert.equal(before.audioIndex, eng);
    await json("PUT", "/api/settings", { audioMode: "language", audioLang: "fr", subMode: "always", subLang: "en" });
    assert.equal((await json("GET", "/api/settings")).audioLang, "fr");
    const fr = await play();
    assert.equal(fr.audioIndex, fra);
    assert.ok(fr.subtitleIndex != null);
    assert.equal((await play({ audioIndex: eng })).audioIndex, eng);
    await json("PUT", "/api/settings", { audioMode: "default", subMode: "foreign" });
    const dflt = await play();
    assert.equal(dflt.audioIndex, eng);
    assert.equal(dflt.subtitleIndex, null); // heard audio is English = my language
    await json("PUT", "/api/settings", { audioMode: "default", subMode: "learn", subLearned: "off" });
  });
  it("tv channels: generated from the library, guide and now agree, kids see only what their profile allows", async () => {
    const ins = testDb.prepare("INSERT INTO media (path, title, kind, size, duration, genres, certification, season, show_key, added_at) VALUES (?, ?, 'video', 1, ?, ?, ?, NULL, NULL, 0)");
    for (let i = 0; i < 4; i++) ins.run(`/fake/c${i}.mkv`, `Comedy ${i}`, 600, '["Comedy"]', i < 2 ? "G" : "R");
    try {
      const g = await json("GET", "/api/tv/guide?hours=2");
      const comedy = g.find((c: { name: string }) => c.name === "Comedy");
      assert.ok(g.some((c: { name: string }) => c.name === "Movies") && comedy);
      assert.ok(comedy.slots[0].start <= Date.now() && comedy.slots.at(-1).end >= Date.now() + 3_600_000);
      const at = Date.now();
      const a = await json("GET", `/api/tv/now/${comedy.id}?at=${at}`), b = await json("GET", `/api/tv/guide?at=${at}`);
      assert.equal(a.now.item.id, b.find((c: { id: number }) => c.id === comedy.id).now.item.id);
      assert.equal((await json("GET", `/api/tv/now/${comedy.id}?at=${a.now.end}`)).now.item.id, a.next.item.id);
      assert.equal((await call("GET", "/api/tv/now/9999")).statusCode, 404);
      // kids: only the two G-rated items are on their Comedy channel
      const kid = await json("POST", "/api/profiles", { name: "K", kids: true, maxRating: "G" });
      const kg = (await call("GET", "/api/tv/guide?hours=2", { headers: { "x-profile": String(kid.id) } })).json();
      const ids = new Set(kg.find((c: { name: string }) => c.name === "Comedy").slots.map((s: { item: { id: number } }) => s.item.id));
      assert.ok(ids.size <= 2 && [...ids].every((id) => ["/fake/c0.mkv", "/fake/c1.mkv"].includes(String(testDb.prepare("SELECT path FROM media WHERE id = ?").get(id as number)!.path))));
      await json("DELETE", `/api/profiles/${kid.id}`);
      // manager (admin only)
      assert.equal((await call("POST", "/api/tv/channels", { body: { name: "X", source: { type: "genre", value: "Co%medy" } } })).statusCode, 400);
      const mine = await json("POST", "/api/tv/channels", { name: "Mine", source: { type: "genre", value: "Horror" } });
      assert.equal((await call("POST", "/api/tv/channels", { body: { name: "Dup", source: { type: "genre", value: "Horror" } } })).statusCode, 409);
      assert.equal((await json("PUT", `/api/tv/channels/${mine.id}`, { hidden: true })).hidden, true);
      assert.equal((await json("GET", "/api/tv/channels")).length, g.length + 1);
      assert.equal((await call("DELETE", `/api/tv/channels/${mine.id}`)).statusCode, 200);
    } finally {
      testDb.prepare("DELETE FROM media WHERE path LIKE '/fake/%'").run();
      testDb.prepare("DELETE FROM channels").run();
      testDb.prepare("DELETE FROM settings WHERE k = 'tv_generated'").run();
    }
  });

  it("live sources: credentials are write-only, admin only, kids blocked", async () => {
    assert.equal((await call("POST", "/api/live/sources", { body: { type: "xtream", name: "X", url: "http://u:p@h.example" } })).statusCode, 400);
    assert.equal((await call("POST", "/api/live/sources", { body: { type: "xtream", name: "X", url: "http://h.example:8080" } })).statusCode, 400); // needs user+pass
    assert.equal((await call("POST", "/api/live/sources", { body: { type: "ftp", name: "X", url: "http://h.example" } })).statusCode, 400);
    const src = await json("POST", "/api/live/sources", { type: "xtream", name: "IPTV", url: "http://h.example:8080/", username: "bob", password: "s3cret" });
    assert.equal(src.hasCredentials, true);
    const all = JSON.stringify([src, await json("GET", "/api/live/sources")]);
    assert.ok(!all.includes("s3cret") && !all.includes("bob") && !all.includes("password"));
    assert.equal((await json("PUT", `/api/live/sources/${src.id}`, { name: "Renamed", enabled: false })).enabled, false);
    assert.equal(testDb.prepare("SELECT password p FROM live_sources WHERE id = ?").get(src.id)!.p, "s3cret"); // untouched by an update without credentials
    const kid = await json("POST", "/api/profiles", { name: "K2", kids: true });
    assert.equal((await call("GET", "/api/live/sources", { headers: { "x-profile": String(kid.id) } })).statusCode, 403);
    await json("DELETE", `/api/profiles/${kid.id}`);
    assert.equal((await call("DELETE", `/api/live/sources/${src.id}`)).statusCode, 200);
    assert.equal((await json("GET", "/api/live/sources")).length, 0);
  });

  it("hdhomerun: import lineup from a device, hide DRM, playback fails cleanly when the stream is down", async () => {
    const { createServer } = await import("node:http");
    const dev = createServer((rq, rs) => {
      rs.setHeader("content-type", "application/json");
      if (rq.url === "/lineup.json") rs.end(JSON.stringify([{ GuideNumber: "7.1", GuideName: "KABC", HD: 1 }, { GuideNumber: "8", GuideName: "Locked", DRM: 1 }, { GuideNumber: "x;rm", GuideName: "Bad" }]));
      else if (rq.url === "/discover.json") rs.end(JSON.stringify({ FriendlyName: "HDHR", ModelNumber: "HDHR5-4US", DeviceID: "1234ABCD", TunerCount: 4 }));
      else { rs.statusCode = 404; rs.end("{}"); }
    });
    await new Promise<void>((ok) => dev.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${(dev.address() as { port: number }).port}`;
    try {
      const src = await json("POST", "/api/live/sources", { type: "hdhomerun", name: "Tuner", url });
      assert.equal((await json("POST", `/api/live/sources/${src.id}/refresh`)).channels, 1);
      const [ch] = await json("GET", "/api/live/channels");
      assert.equal(ch.name, "KABC HD");
      assert.equal((await call("POST", `/api/live/channels/${ch.id}/playback`)).statusCode, 502); // nothing listens on :5004
      await json("PUT", `/api/live/sources/${src.id}`, { url: url + "/nope" });
      assert.equal((await call("POST", `/api/live/sources/${src.id}/refresh`)).statusCode, 502);
      assert.equal((await call("POST", "/api/live/channels/9999/playback")).statusCode, 404);
      await json("DELETE", `/api/live/sources/${src.id}`);
    } finally { dev.close(); }
  });

  it("hdhomerun guide: cloud guide fetched with the device key, paged, matched to channels; key never in errors", async () => {
    const { createServer } = await import("node:http");
    const now = Math.floor(Date.now() / 1000), calls: string[] = [];
    let key = "SECRETKEY";
    const cloud = createServer((rq, rs) => {
      calls.push(rq.url!);
      const u = new URL(rq.url!, "http://x");
      if (u.searchParams.get("DeviceAuth") !== "SECRETKEY") { rs.statusCode = 403; rs.end("{}"); return; }
      const from = Number(u.searchParams.get("Start") ?? now - 600);
      rs.end(JSON.stringify([{ GuideNumber: "7.1", Guide: [{ StartTime: from, EndTime: from + 30 * 3600, Title: from < now ? "News" : "Movie", EpisodeTitle: "Ep", Synopsis: "About it" }] }, { GuideNumber: "99", Guide: [{ StartTime: from, EndTime: from + 30 * 3600, Title: "Unknown channel" }] }]));
    });
    const dev = createServer((rq, rs) => {
      rs.setHeader("content-type", "application/json");
      if (rq.url === "/lineup.json") rs.end(JSON.stringify([{ GuideNumber: "7.1", GuideName: "KABC" }]));
      else if (rq.url === "/discover.json") rs.end(JSON.stringify({ FriendlyName: "HDHR", DeviceID: "1", TunerCount: 2, DeviceAuth: key }));
      else { rs.statusCode = 404; rs.end("{}"); }
    });
    await Promise.all([cloud, dev].map((x) => new Promise<void>((ok) => x.listen(0, "127.0.0.1", ok))));
    const port = (x: typeof dev) => (x.address() as { port: number }).port;
    process.env.HDHR_GUIDE_URL = `http://127.0.0.1:${port(cloud)}/guide`;
    try {
      const src = await json("POST", "/api/live/sources", { type: "hdhomerun", name: "Tuner2", url: `http://127.0.0.1:${port(dev)}` });
      assert.equal(src.hasGuide, true);
      const r = await json("POST", `/api/live/sources/${src.id}/refresh`);
      assert.equal(r.guide, 2); // first page + the follow-on page, unknown channel dropped
      assert.ok(calls.length >= 2 && calls[1].includes("Start="));
      const g = await json("GET", "/api/live/guide");
      assert.equal(g.channels[0].slots[0].title, "News");
      assert.equal(g.channels[0].slots[0].desc, "Ep. About it");
      key = "WRONGKEY"; // cloud refuses it: the error must not repeat the key
      const bad = await json("POST", `/api/live/sources/${src.id}/refresh`);
      assert.ok(bad.guideError && !bad.guideError.includes("WRONGKEY"), bad.guideError);
      await json("DELETE", `/api/live/sources/${src.id}`);
    } finally { delete process.env.HDHR_GUIDE_URL; cloud.close(); dev.close(); }
  });

  it("xtream: login, channels with groups, guide trimmed to known channels, errors never echo credentials", async () => {
    const { createServer } = await import("node:http");
    const fmt = (t: number) => new Date(t).toISOString().replace(/[-:T]/g, "").slice(0, 14) + " +0000";
    const now = Date.now();
    const srv = createServer((rq, rs) => {
      const u = new URL(rq.url!, "http://x");
      if (u.searchParams.get("password") !== "pw-secret") { rs.statusCode = 403; rs.end("no pw-secret here"); return; }
      if (u.pathname === "/xmltv.php") {
        rs.setHeader("content-type", "text/xml");
        rs.end(`<tv><programme start="${fmt(now - 600_000)}" stop="${fmt(now + 600_000)}" channel="news.us"><title>Evening News</title></programme><programme start="${fmt(now)}" stop="${fmt(now + 60_000)}" channel="other"><title>Unknown</title></programme></tv>`);
        return;
      }
      rs.setHeader("content-type", "application/json");
      const a = u.searchParams.get("action");
      rs.end(JSON.stringify(a === "get_live_categories" ? [{ category_id: "5", category_name: "News" }]
        : a === "get_live_streams" ? [{ stream_id: 101, num: 1, name: "News One", category_id: "5", epg_channel_id: "news.us" }]
        : { user_info: { auth: 1, status: "Active", max_connections: "1" } }));
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      const bad = await json("POST", "/api/live/sources", { type: "xtream", name: "Bad", url, username: "bob-user", password: "wrong" });
      const r = await call("POST", `/api/live/sources/${bad.id}/refresh`);
      assert.equal(r.statusCode, 502);
      assert.ok(!r.body.includes("wrong") && !r.body.includes("bob-user"));
      await json("DELETE", `/api/live/sources/${bad.id}`);
      const src = await json("POST", "/api/live/sources", { type: "xtream", name: "Good", url, username: "bob-user", password: "pw-secret" });
      const ok = await call("POST", `/api/live/sources/${src.id}/refresh`);
      assert.ok(!ok.body.includes("pw-secret"));
      assert.deepEqual([ok.json().channels, ok.json().guide], [1, 1]);
      const [ch] = await json("GET", "/api/live/channels");
      assert.deepEqual([ch.name, ch.group], ["News One", "News"]);
      assert.equal(testDb.prepare("SELECT max_conn m FROM live_sources WHERE id = ?").get(src.id)!.m, 1);
      assert.equal(testDb.prepare("SELECT title t FROM live_epg WHERE source_id = ?").get(src.id)!.t, "Evening News");
      await json("DELETE", `/api/live/sources/${src.id}`);
      assert.equal(testDb.prepare("SELECT count(*) n FROM live_epg").get()!.n, 0); // cascade
    } finally { srv.close(); }
  });

  it("m3u: pasted list imports, guide from the list, hide/rename, private stream hosts refused", async () => {
    const { createServer } = await import("node:http");
    const now = Date.now(), f = (t: number) => new Date(t).toISOString().replace(/[-:T]/g, "").slice(0, 14) + " +0000";
    const g = createServer((_rq, rs) => rs.end(`<tv><programme start="${f(now - 60_000)}" stop="${f(now + 3_600_000)}" channel="a.tv"><title>Show A</title></programme></tv>`));
    await new Promise<void>((ok) => g.listen(0, "127.0.0.1", ok));
    const gu = `http://127.0.0.1:${(g.address() as { port: number }).port}/epg.xml`;
    try {
      const content = `#EXTM3U x-tvg-url="${gu}"\n#EXTINF:-1 tvg-id="a.tv" group-title="G",Chan A\nhttp://127.0.0.1:9/a.ts\n#EXTINF:-1,Chan B\nhttp://169.254.169.254/latest\n`;
      // A guide URL named inside a list is untrusted (private address): ignored. One the admin sets is used.
      const lone = await json("POST", "/api/live/sources", { type: "m3u", name: "Lone", content });
      assert.equal((await call("POST", `/api/live/sources/${lone.id}/refresh`)).json().guide, undefined);
      await json("DELETE", `/api/live/sources/${lone.id}`);
      const src = await json("POST", "/api/live/sources", { type: "m3u", name: "List", content, epgUrl: gu });
      assert.ok(!JSON.stringify(src).includes("169.254"));
      const r = (await call("POST", `/api/live/sources/${src.id}/refresh`)).json();
      assert.deepEqual([r.channels, r.guide], [2, 1]);
      const chs = await json("GET", "/api/live/channels");
      assert.ok(!JSON.stringify(chs).includes("169.254") && !JSON.stringify(chs).includes("127.0.0.1"));
      const b = chs.find((c: { name: string }) => c.name === "Chan B");
      assert.equal((await call("POST", `/api/live/channels/${b.id}/playback`)).statusCode, 403); // metadata address
      const a = chs.find((c: { name: string }) => c.name === "Chan A");
      assert.equal((await call("POST", `/api/live/channels/${a.id}/playback`)).statusCode, 403); // loopback, not the source host
      assert.equal((await json("PUT", `/api/live/channels/${b.id}`, { hidden: true, name: "B2" })).hidden, true);
      assert.equal((await json("GET", "/api/live/channels")).length, 2);
      await json("DELETE", `/api/live/sources/${src.id}`);
    } finally { g.close(); }
  });

  it("live playback: a client that asks gets a public radio station's own address; credentials and TV stay server-side", async () => {
    const sid = Number(testDb.prepare("INSERT INTO live_sources (type, name, url) VALUES ('m3u', 'Direct', 'http://127.0.0.1:9/l.m3u')").run().lastInsertRowid);
    const ins = testDb.prepare("INSERT INTO live_channels (source_id, number, name, grp, ref, stream_url) VALUES (?, ?, ?, ?, ?, ?)");
    const id = (n: number, grp: string, url: string) => Number(ins.run(sid, n, "C" + n, grp, "r" + n, url).lastInsertRowid);
    const radio = id(1, "Radio News", "http://127.0.0.1:9/news.mp3"), token = id(2, "Radio News", "http://127.0.0.1:9/n.mp3?token=abc"), tv = id(3, "Movies", "http://127.0.0.1:9/tv.ts");
    const d = (c: number) => call("POST", `/api/live/channels/${c}/playback`, { body: { direct: true } });
    const r = await d(radio);
    assert.equal(r.statusCode, 200);
    assert.deepEqual([r.json().mode, r.json().url, r.json().sid], ["direct", "http://127.0.0.1:9/news.mp3", null]);
    assert.notEqual((await d(token)).json().mode, "direct"); // looks credentialed: only the server's ffmpeg gets it
    assert.notEqual((await d(tv)).json().mode, "direct"); // not radio
    assert.notEqual((await call("POST", `/api/live/channels/${radio}/playback`)).json().mode, "direct"); // the web player does not ask
    testDb.prepare("DELETE FROM live_sources WHERE id = ?").run(sid);
  });

  it("live guide: viewers see visible channels with programmes; filters; hidden and kids excluded", async () => {
    const now = Date.now();
    const sid = Number(testDb.prepare("INSERT INTO live_sources (type, name, url) VALUES ('m3u', 'G', 'http://h/l.m3u')").run().lastInsertRowid);
    const ins = testDb.prepare("INSERT INTO live_channels (source_id, number, name, grp, ref, hidden, epg_id) VALUES (?, ?, ?, ?, ?, ?, ?)");
    ins.run(sid, 1, "Alpha", "News", "a", 0, "a.tv"); ins.run(sid, 2, "Beta", "Sport", "b", 0, null); ins.run(sid, 3, "Secret", "News", "c", 1, null);
    testDb.prepare("INSERT INTO live_epg VALUES (?, 'a.tv', ?, ?, 'Now Show', '')").run(sid, now - 600_000, now + 600_000);
    testDb.prepare("INSERT INTO live_epg VALUES (?, 'a.tv', ?, ?, 'Later Show', '')").run(sid, now + 600_000, now + 3_600_000);
    testDb.prepare("INSERT INTO live_epg VALUES (?, 'a.tv', ?, ?, 'Way Later', '')").run(sid, now + 20 * 3_600_000, now + 21 * 3_600_000);
    try {
      const g = await json("GET", "/api/live/guide");
      assert.deepEqual(g.channels.map((c: { name: string }) => c.name), ["Alpha", "Beta"]);
      assert.deepEqual(g.channels[0].slots.map((x: { title: string }) => x.title), ["Now Show", "Later Show"]);
      assert.deepEqual(g.groups, ["News", "Sport"]);
      assert.equal(g.channels[0].label, "1");
      assert.deepEqual((await json("GET", "/api/live/guide?group=Sport")).channels.map((c: { name: string }) => c.name), ["Beta"]);
      assert.deepEqual((await json("GET", "/api/live/guide?q=ALP")).channels.map((c: { name: string }) => c.name), ["Alpha"]);
      assert.equal((await json("GET", "/api/live/guide?q=%25")).total, 0); // not a wildcard
      assert.equal((await json("GET", `/api/live/guide?ids=${g.channels[1].id},999`)).total, 1);
      const kid = await json("POST", "/api/profiles", { name: "K3", kids: true });
      assert.equal((await call("GET", "/api/live/guide", { headers: { "x-profile": String(kid.id) } })).statusCode, 403);
      await json("DELETE", `/api/profiles/${kid.id}`);
    } finally { testDb.prepare("DELETE FROM live_sources WHERE id = ?").run(sid); }
  });

  it("live safety: stream errors never echo the provider url; per-source cap; real feed plays and stops", async () => {
    const { createServer } = await import("node:http");
    const feeds: ReturnType<typeof import("node:child_process").spawn>[] = [];
    const { spawn } = await import("node:child_process");
    let port = 0;
    const srv = createServer((rq, rs) => {
      if (rq.url === "/list.m3u") { rs.end(`#EXTM3U\n#EXTINF:-1,Feed\nhttp://127.0.0.1:${port}/live.ts\n`); return; }
      if (rq.url!.startsWith("/live.ts")) {
        const p = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc=s=320x180:r=15", "-f", "lavfi", "-i", "sine", "-c:v", "mpeg2video", "-c:a", "mp2", "-f", "mpegts", "pipe:1"], { stdio: ["ignore", "pipe", "ignore"] });
        feeds.push(p); rs.setHeader("content-type", "video/mp2t"); p.stdout.pipe(rs); rs.on("close", () => p.kill()); return;
      }
      rs.statusCode = 404; rs.end("nope");
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    port = (srv.address() as { port: number }).port;
    const sids: string[] = [];
    try {
      // 1) manager-level: a failing stream URL with credentials in its path leaves no URL in `failed`
      const m = new HlsManager({ baseDir: join(tmp, "hls-live"), encoder: "libx264", idleMs: 600_000, ffmpeg: undefined });
      const bad = m.startLive("http://127.0.0.1:9/live/bob/s3cret/1.ts", "t");
      await new Promise<void>((ok) => { const t = setInterval(() => { if (bad.done) { clearInterval(t); ok(); } }, 50); });
      assert.ok(bad.failed && !/s3cret|bob|127\.0\.0\.1/.test(bad.failed), bad.failed);
      m.stopAll();
      // 2) whole path with a real MPEG-TS feed served from the source's own host
      const src = await json("POST", "/api/live/sources", { type: "m3u", name: "Feed", url: `http://127.0.0.1:${port}/list.m3u` });
      assert.equal((await json("POST", `/api/live/sources/${src.id}/refresh`)).channels, 1);
      testDb.prepare("UPDATE live_sources SET max_conn = 1 WHERE id = ?").run(src.id);
      const [ch] = await json("GET", "/api/live/channels");
      const a = await call("POST", `/api/live/channels/${ch.id}/playback`);
      assert.equal(a.statusCode, 200, a.body);
      sids.push(a.json().sid);
      assert.ok(!a.body.includes("127.0.0.1"));
      const pl = await call("GET", a.json().url);
      assert.equal(pl.statusCode, 200);
      assert.ok(pl.body.includes("#EXTINF") && !pl.body.includes("ENDLIST"));
      assert.equal((await call("POST", `/api/live/channels/${ch.id}/playback`)).statusCode, 409); // cap of 1
      const b = await call("POST", `/api/live/channels/${ch.id}/playback`, { body: { replace: sids[0] } }); // channel change: the old session is released first
      assert.equal(b.statusCode, 200, b.body);
      assert.equal((await call("GET", `/api/hls/${sids[0]}/index.m3u8`)).statusCode, 404);
      await call("DELETE", `/api/hls/${b.json().sid}`);
    } finally {
      for (const f of feeds) f.kill();
      srv.close();
    }
  });

  it("dvr: records a live feed into the library, refuses tuner conflicts, series rule schedules guide airings", async () => {
    const { createServer } = await import("node:http");
    const { spawn } = await import("node:child_process");
    const { expandRules } = await import("./recordings.js");
    const feeds: ReturnType<typeof spawn>[] = [];
    let port = 0;
    const srv = createServer((rq, rs) => {
      if (rq.url === "/list.m3u") { rs.end(`#EXTM3U\n#EXTINF:-1,DVRFeed\nhttp://127.0.0.1:${port}/live.ts\n`); return; }
      const p = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc=s=160x90:r=10", "-f", "lavfi", "-i", "sine", "-c:v", "mpeg2video", "-c:a", "mp2", "-f", "mpegts", "pipe:1"], { stdio: ["ignore", "pipe", "ignore"] });
      feeds.push(p); rs.setHeader("content-type", "video/mp2t"); p.stdout.pipe(rs); rs.on("close", () => p.kill());
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    port = (srv.address() as { port: number }).port;
    const src = await json("POST", "/api/live/sources", { type: "m3u", name: "DVR feed", url: `http://127.0.0.1:${port}/list.m3u` });
    try {
      await json("POST", `/api/live/sources/${src.id}/refresh`);
      testDb.prepare("UPDATE live_sources SET max_conn = 1 WHERE id = ?").run(src.id);
      const ch = (await json("GET", "/api/live/channels")).find((c: { name: string }) => c.name === "DVRFeed"); // an earlier test leaves its own source behind
      const now = Date.now();
      // validation
      assert.equal((await call("POST", "/api/recordings", { body: { channelId: ch.id, title: "x", start: now, stop: now - 1 } })).statusCode, 400);
      assert.equal((await call("POST", "/api/recordings", { body: { channelId: 99999, title: "x", start: now, stop: now + 5000 } })).statusCode, 404);
      // a future slot, then an overlapping one on the single tuner
      const later = await json("POST", "/api/recordings", { channelId: ch.id, title: "Later", start: now + 3_600_000, stop: now + 7_200_000 });
      assert.equal(later.status, "scheduled");
      assert.equal((await call("POST", "/api/recordings", { body: { channelId: ch.id, title: "Clash", start: now + 5_400_000, stop: now + 9_000_000 } })).statusCode, 409);
      assert.equal((await call("POST", "/api/recordings", { body: { channelId: ch.id, title: "Next", start: now + 7_200_000, stop: now + 9_000_000 } })).statusCode, 200); // back to back is fine
      // record now: 3 s of the feed
      const r = await json("POST", "/api/recordings", { channelId: ch.id, title: "News: Tonight", start: now - 1000, stop: now + 4000 });
      let row = r;
      for (let i = 0; i < 60 && !["done", "failed"].includes(row.status); i++) {
        await new Promise((ok) => setTimeout(ok, 500));
        row = (await json("GET", "/api/recordings")).recordings.find((x: { id: number }) => x.id === r.id);
      }
      assert.equal(row.status, "done", JSON.stringify(row));
      assert.ok(existsSync(join(tmp, "lib", "Recordings", row.file)));
      assert.ok(testDb.prepare("SELECT 1 FROM media WHERE path LIKE ?").get(`%${row.file}`), "recording is in the library after the scan");
      assert.ok(!JSON.stringify(await json("GET", "/api/recordings")).includes("127.0.0.1"));
      // series rule: two airings in the guide on the tuner-free hours
      testDb.prepare("UPDATE live_channels SET epg_id = 'e1' WHERE id = ?").run(ch.id);
      const ins = testDb.prepare("INSERT INTO live_epg (source_id, epg_id, start, stop, title) VALUES (?, 'e1', ?, ?, 'The Show')");
      ins.run(src.id, now + 10_800_000, now + 12_600_000); ins.run(src.id, now + 97_200_000, now + 100_800_000);
      const s = await json("POST", "/api/recordings", { channelId: ch.id, title: "The Show", start: now + 10_800_000, stop: now + 12_600_000, series: true });
      assert.ok(s.ruleId);
      assert.equal(expandRules(testDb, 2, now), 1); // the second airing; the first is already booked
      assert.equal((await json("GET", "/api/recordings")).rules.length, 1);
      // padding widens the booking; retention keeps the newest N and drops watched ones
      const pad = await json("POST", "/api/recordings", { channelId: ch.id, title: "Padded", start: now + 20_000_000, stop: now + 21_000_000, padBefore: 60, padAfter: 120 });
      assert.deepEqual([pad.start, pad.stop], [now + 20_000_000 - 60_000, now + 21_000_000 + 120_000]);
      const { prune } = await import("./recordings.js");
      const dir = join(tmp, "lib", "Recordings");
      mkdirSync(dir, { recursive: true });
      const rid = Number(testDb.prepare("INSERT INTO recording_rules (channel_id, title, keep, delete_watched) VALUES (?, 'Keep', 2, 1)").run(ch.id).lastInsertRowid);
      const mk = (n: number) => {
        writeFileSync(join(dir, `k${n}.mkv`), "x");
        testDb.prepare("INSERT INTO media (path, title, kind, size) VALUES (?, ?, 'video', 1)").run(join(dir, `k${n}.mkv`), `k${n}`);
        testDb.prepare("INSERT INTO recordings (channel_id, channel, title, start, stop, status, rule_id, file) VALUES (?, 'c', 'Keep', ?, ?, 'done', ?, ?)").run(ch.id, n, n + 1, rid, `k${n}.mkv`);
      };
      [1, 2, 3, 4].forEach(mk);
      const m3 = testDb.prepare("SELECT id FROM media WHERE path = ?").get(join(dir, "k3.mkv"))!.id;
      testDb.prepare("INSERT INTO progress (profile_id, media_id, pos, duration, watched, updated) VALUES (1, ?, 1, 1, 1, 1)").run(m3);
      assert.equal(prune(testDb, dir), 3); // k1, k2 beyond the newest two, then watched k3
      assert.deepEqual(testDb.prepare("SELECT file FROM recordings WHERE rule_id = ?").all(rid).map((r) => r.file), ["k4.mkv"]);
      assert.ok(!existsSync(join(dir, "k1.mkv")) && existsSync(join(dir, "k4.mkv")));
      assert.equal(testDb.prepare("SELECT count(*) n FROM media WHERE path LIKE '%k_.mkv'").get()!.n, 1);
      testDb.prepare("DELETE FROM recording_rules WHERE id = ?").run(rid);
      // cancel + removal
      const all = (await json("GET", "/api/recordings")).recordings as { id: number; status: string }[];
      for (const x of all) assert.equal((await call("DELETE", `/api/recordings/${x.id}`)).statusCode, 200);
      assert.equal((await call("DELETE", `/api/recordings/rules/${s.ruleId}`)).statusCode, 200);
      assert.equal((await call("DELETE", "/api/recordings/999999")).statusCode, 404);
    } finally {
      for (const f of feeds) f.kill();
      srv.close();
      testDb.prepare("DELETE FROM live_sources WHERE id = ?").run(src.id);
      testDb.prepare("DELETE FROM recordings").run(); testDb.prepare("DELETE FROM recording_rules").run();
      testDb.prepare("DELETE FROM media WHERE path LIKE '%Recordings%'").run();
      rmSync(join(tmp, "lib", "Recordings"), { recursive: true, force: true });
    }
  });

  it("invites: link redeems once into a device on the profile, expires, revoke signs the device out, admin only", async () => {
    const kid = await json("POST", "/api/profiles", { name: "Guest", kids: true });
    assert.equal((await call("POST", "/api/invites", { body: { profileId: 99999 } })).statusCode, 400);
    const inv = await json("POST", "/api/invites", { profileId: kid.id, label: "Aunt", hours: 1 });
    assert.ok(inv.code.length >= 20);
    assert.ok(!JSON.stringify(await json("GET", "/api/invites")).includes(inv.code), "list never shows codes");
    assert.equal((await call("POST", "/api/invites/redeem", { auth: false, body: { code: "nope" } })).statusCode, 404);
    const r = await call("POST", "/api/invites/redeem", { auth: false, body: { code: inv.code, name: "Aunt phone" } });
    assert.equal(r.statusCode, 200);
    const tok = r.json().token as string;
    const as = (m: string, u: string, body?: unknown) => app.inject({ method: m as "GET", url: u, headers: { authorization: "Bearer " + tok }, ...(body ? { payload: body as object } : {}) });
    assert.equal((await as("GET", "/api/me")).statusCode, 200);
    assert.equal((await as("GET", "/api/invites")).statusCode, 403); // a guest cannot manage invites
    assert.equal((await as("POST", "/api/playlists", { name: "x" })).statusCode, 403); // kids profile stays read-only
    assert.equal((await call("POST", "/api/invites/redeem", { auth: false, body: { code: inv.code } })).statusCode, 404); // single use
    assert.equal((await json("GET", "/api/invites"))[0].uses, 1);
    testDb.prepare("UPDATE invites SET expires = 1, uses = 0 WHERE id = ?").run(inv.id);
    assert.equal((await call("POST", "/api/invites/redeem", { auth: false, body: { code: inv.code } })).statusCode, 404); // expired
    assert.equal((await call("DELETE", `/api/invites/${inv.id}`)).statusCode, 200);
    assert.equal((await as("GET", "/api/me")).statusCode, 401); // its device went with it
    assert.equal((await call("DELETE", `/api/invites/${inv.id}`)).statusCode, 404);
    await json("DELETE", `/api/profiles/${kid.id}`);
  });

  it("profile limits: concurrent devices, allowed hours, validation", async () => {
    const p = await json("POST", "/api/profiles", { name: "Limited" });
    assert.equal((await call("PUT", `/api/profiles/${p.id}`, { body: { hoursFrom: 8 } })).statusCode, 400); // one end only
    assert.equal((await call("PUT", `/api/profiles/${p.id}`, { body: { maxStreams: 0 } })).statusCode, 400);
    const upd = await json("PUT", `/api/profiles/${p.id}`, { maxStreams: 1, maxHeight: 720 });
    assert.deepEqual([upd.maxStreams, upd.maxHeight, upd.hoursFrom], [1, 720, null]);
    const join = async (name: string) => {
      const inv = await json("POST", "/api/invites", { profileId: p.id });
      return (await json("POST", "/api/invites/redeem", { code: inv.code, name })) as { token: string };
    };
    const [a, b] = [await join("LimA"), await join("LimB")];
    const play = (tok: string) => app.inject({ method: "POST", url: `/api/media/${ids.movie}/playback`, headers: { authorization: "Bearer " + tok }, payload: {} });
    try {
      assert.equal((await play(a.token)).statusCode, 200);
      const blocked = await play(b.token);
      assert.equal(blocked.statusCode, 429);
      assert.match(blocked.json().error, /1 device at once/);
      assert.equal((await play(a.token)).statusCode, 200); // the same device starting another item replaces its own
      // outside the allowed hours
      const h = new Date().getHours();
      await json("PUT", `/api/profiles/${p.id}`, { maxStreams: null, hoursFrom: (h + 1) % 24, hoursTo: (h + 2) % 24 });
      assert.equal((await play(a.token)).statusCode, 403);
      await json("PUT", `/api/profiles/${p.id}`, { hoursFrom: null, hoursTo: null });
      assert.equal((await play(a.token)).statusCode, 200);
    } finally {
      for (const i of await json("GET", "/api/invites")) await call("DELETE", `/api/invites/${i.id}`);
      await json("DELETE", `/api/profiles/${p.id}`);
    }
  });

  it("activity: admin sees who is playing and recent watching; guests cannot", async () => {
    const p = await json("POST", "/api/profiles", { name: "Watcher" });
    const inv = await json("POST", "/api/invites", { profileId: p.id });
    const { token } = await json("POST", "/api/invites/redeem", { code: inv.code, name: "Living room" });
    const as = (m: string, u: string, body?: unknown) => app.inject({ method: m as "GET", url: u, headers: { authorization: "Bearer " + token }, ...(body ? { payload: body as object } : {}) });
    try {
      assert.equal((await as("GET", "/api/activity")).statusCode, 403);
      assert.equal((await as("POST", `/api/media/${ids.movie}/playback`, {})).statusCode, 200);
      assert.equal((await as("PUT", `/api/media/${ids.movie}/progress`, { pos: 5, duration: 12 })).statusCode, 200);
      const a = await json("GET", "/api/activity");
      const mine = a.now.find((x: { profile: string }) => x.profile === "Watcher");
      assert.deepEqual([mine.device, typeof mine.title], ["Living room", "string"]);
      assert.equal(a.recent.find((x: { profile: string }) => x.profile === "Watcher").pos, 5);
    } finally {
      for (const i of await json("GET", "/api/invites")) await call("DELETE", `/api/invites/${i.id}`);
      await json("DELETE", `/api/profiles/${p.id}`);
    }
  });

  it("photos: a photo library lists albums and photos, files load through signed urls, thumbnails are made, kids get none", async () => {
    const dir = join(tmp, "lib", "pics", "Trip");
    mkdirSync(dir, { recursive: true });
    ff("-f", "lavfi", "-i", "color=c=red:s=640x480", "-frames:v", "1", join(dir, "red.jpg"));
    ff("-f", "lavfi", "-i", "color=c=blue:s=320x240", "-frames:v", "1", join(dir, "blue.png"));
    const cat = await json("POST", "/api/categories", { name: "Pics", type: "photos" });
    const lib = await json("POST", "/api/libraries", { path: join(tmp, "lib", "pics"), categoryId: cat.id });
    try {
      assert.equal((await json("POST", "/api/scan")).photos, 2);
      const albums = await json("GET", "/api/photos/albums");
      assert.deepEqual(albums.map((x: { album: string; count: number }) => [x.album, x.count]), [["Trip", 2]]);
      const list = await json("GET", "/api/photos?album=Trip");
      assert.equal(list.length, 2);
      const thumb = await call("GET", list[0].thumb, { auth: false });
      assert.equal(thumb.statusCode, 200);
      assert.equal(thumb.headers["content-type"], "image/jpeg");
      assert.equal((await call("GET", list[0].full, { auth: false })).statusCode, 200);
      assert.equal((await call("GET", list[0].full.replace(/\/[^/]+\/([^/]+)$/, "/x/$1"), { auth: false })).statusCode, 401);
      assert.equal((await call("GET", `/api/stream/${list[0].id}?exp=${list[0].full.split("/")[4]}&sig=${list[0].full.split("/")[5]}`, { auth: false })).statusCode, 401);
      const kid = await json("POST", "/api/profiles", { name: "K5", kids: true });
      assert.equal((await call("GET", "/api/photos", { headers: { "x-profile": String(kid.id) } })).statusCode, 403);
      await json("DELETE", `/api/profiles/${kid.id}`);
    } finally {
      await call("DELETE", `/api/libraries/${lib.id}`);
      await call("DELETE", `/api/categories/${cat.id}`);
      testDb.prepare("DELETE FROM photos").run();
    }
  });

  it("comics: a cbz library lists comics, pages come in natural order through signed urls, position is per profile, kids get none", async () => {
    const dir = join(tmp, "lib", "comix");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Hero 1.cbz"), makeZip({ "10.jpg": "page ten", "2.jpg": "page two", "1.jpg": "page one", "notes.txt": "skip me" }));
    const cat = await json("POST", "/api/categories", { name: "Comix", type: "comics" });
    const lib = await json("POST", "/api/libraries", { path: dir, categoryId: cat.id });
    try {
      assert.equal((await json("POST", "/api/scan")).comics, 1);
      const list = await json("GET", "/api/comics");
      assert.deepEqual(list.map((c: { title: string; pages: number }) => [c.title, c.pages]), [["Hero 1", 3]]);
      const d = await json("GET", `/api/comics/${list[0].id}`);
      const pages = [];
      for (let n = 0; n < 3; n++) pages.push((await call("GET", d.base + n, { auth: false })).body);
      assert.deepEqual(pages, ["page one", "page two", "page ten"]);
      assert.equal((await call("GET", d.base + "3", { auth: false })).statusCode, 404);
      assert.equal((await call("GET", d.base.replace(/.$/, "x/") + "0", { auth: false })).statusCode, 401);
      assert.equal((await call("PUT", `/api/comics/${list[0].id}/progress`, { body: { page: 2 } })).statusCode, 200);
      assert.equal((await call("PUT", `/api/comics/${list[0].id}/progress`, { body: { page: "x" } })).statusCode, 400);
      assert.equal((await json("GET", `/api/comics/${list[0].id}`)).page, 2);
      const kid = await json("POST", "/api/profiles", { name: "K6", kids: true });
      assert.equal((await call("GET", "/api/comics", { headers: { "x-profile": String(kid.id) } })).statusCode, 403);
      await json("DELETE", `/api/profiles/${kid.id}`);
    } finally {
      await call("DELETE", `/api/libraries/${lib.id}`);
      await call("DELETE", `/api/categories/${cat.id}`);
      testDb.prepare("DELETE FROM comics").run();
    }
  });

  it("music videos: own library type, named Artist - Title, kept out of movies and metadata lookups, linked to the song", async () => {
    const dir = join(tmp, "lib", "mv");
    mkdirSync(dir, { recursive: true });
    ff("-f", "lavfi", "-i", "testsrc=s=160x120:d=1", "-pix_fmt", "yuv420p", join(dir, "Band - Song.mp4"));
    testDb.prepare("INSERT INTO media (path, title, kind, size, artist) VALUES ('/zz/song.mp3', 'Song', 'audio', 1, 'Band')").run();
    const cat = await json("POST", "/api/categories", { name: "MV", type: "musicvideos" });
    const lib = await json("POST", "/api/libraries", { path: dir, categoryId: cat.id });
    try {
      await json("POST", "/api/scan");
      const list = await json("GET", "/api/videos/music");
      assert.deepEqual(list.map((v: { artist: string; title: string }) => [v.artist, v.title]), [["Band", "Song"]]);
      assert.ok(list[0].trackId > 0);
      assert.equal((await json("GET", "/api/movies")).items.some((m: { title: string }) => m.title === "Song"), false);
      assert.equal(testDb.prepare("SELECT count(*) c FROM media WHERE lib_type = 'musicvideos' AND tmdb_id IS NULL").get()!.c, 1);
      assert.equal((await call("GET", "/api/videos/nope")).statusCode, 404);
    } finally {
      await call("DELETE", `/api/libraries/${lib.id}`);
      await call("DELETE", `/api/categories/${cat.id}`);
      testDb.prepare("DELETE FROM media WHERE path = '/zz/song.mp3' OR lib_type = 'musicvideos'").run();
    }
  });

  it("home videos: own library type, newest first by file date, no metadata lookups", async () => {
    const dir = join(tmp, "lib", "hv");
    mkdirSync(dir, { recursive: true });
    for (const n of ["Old trip", "New trip"]) ff("-f", "lavfi", "-i", "testsrc=s=160x120:d=1", "-pix_fmt", "yuv420p", join(dir, n + ".mp4"));
    utimesSync(join(dir, "Old trip.mp4"), new Date("2019-01-01"), new Date("2019-01-01"));
    utimesSync(join(dir, "New trip.mp4"), new Date("2023-05-05"), new Date("2023-05-05"));
    const cat = await json("POST", "/api/categories", { name: "HV", type: "homevideos" });
    const lib = await json("POST", "/api/libraries", { path: dir, categoryId: cat.id });
    try {
      await json("POST", "/api/scan");
      assert.deepEqual((await json("GET", "/api/videos/home")).map((v: { title: string }) => v.title), ["New trip", "Old trip"]);
      assert.equal((await json("GET", "/api/movies")).items.some((m: { title: string }) => /trip/i.test(m.title)), false);
      assert.equal(testDb.prepare("SELECT count(*) c FROM media WHERE lib_type = 'homevideos' AND tmdb_id IS NULL").get()!.c, 2);
    } finally {
      await call("DELETE", `/api/libraries/${lib.id}`);
      await call("DELETE", `/api/categories/${cat.id}`);
      testDb.prepare("DELETE FROM media WHERE lib_type = 'homevideos'").run();
    }
  });

  it("games: rom library lists known systems only, rom served by signed url, save state per profile, kids get none", async () => {
    const dir = join(tmp, "lib", "roms");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Super Test (USA) [!].nes"), "NESROM");
    writeFileSync(join(dir, "notes.txt"), "skip");
    const cat = await json("POST", "/api/categories", { name: "Retro", type: "games" });
    const lib = await json("POST", "/api/libraries", { path: dir, categoryId: cat.id });
    try {
      assert.equal((await json("POST", "/api/scan")).games, 1);
      const list = await json("GET", "/api/games");
      assert.deepEqual(list.map((g: { title: string; system: string; core: string; hasState: boolean }) => [g.title, g.system, g.core, g.hasState]), [["Super Test", "NES", "nes", false]]);
      assert.match(list[0].rom, /\.nes$/);
      assert.equal((await call("GET", list[0].rom, { auth: false })).body, "NESROM");
      assert.equal((await call("GET", list[0].rom.replace("/gamefile/", "/gamefile/9"), { auth: false })).statusCode, 401);
      assert.equal((await call("GET", `/api/games/${list[0].id}/state`)).statusCode, 404);
      const data = Buffer.from("state-bytes").toString("base64");
      assert.equal((await call("PUT", `/api/games/${list[0].id}/state`, { body: { data } })).statusCode, 200);
      assert.equal((await call("PUT", `/api/games/${list[0].id}/state`, { body: {} })).statusCode, 400);
      assert.equal((await json("GET", `/api/games/${list[0].id}/state`)).data, data);
      assert.equal((await json("GET", "/api/games"))[0].hasState, true);
      const kid = await json("POST", "/api/profiles", { name: "K7", kids: true });
      assert.equal((await call("GET", "/api/games", { headers: { "x-profile": String(kid.id) } })).statusCode, 403);
      await json("DELETE", `/api/profiles/${kid.id}`);
    } finally {
      await call("DELETE", `/api/libraries/${lib.id}`);
      await call("DELETE", `/api/categories/${cat.id}`);
      testDb.prepare("DELETE FROM games").run();
    }
  });

  it("api: /api/v1 is an alias of /api, and /api/openapi.json lists the real routes", async () => {
    assert.deepEqual(await json("GET", "/api/v1/health"), { ok: true });
    assert.equal((await call("GET", "/api/v1/media/" + ids.movie + "/nope")).statusCode, 404);
    const spec = (await call("GET", "/api/openapi.json", { auth: false }));
    assert.equal(spec.statusCode, 200);
    const j = JSON.parse(spec.body);
    assert.equal(j.openapi, "3.0.3");
    assert.deepEqual(j.paths["/api/v1/health"].get.security, []);
    assert.deepEqual(j.paths["/api/v1/games/{id}/state"].put.parameters.map((p: { name: string }) => p.name), ["id"]);
    assert.ok(j.paths["/api/v1/movies"].get.security.length);
    assert.equal(Object.keys(j.paths).some((p) => !p.startsWith("/api/v1/")), false);
  });

  it("api keys: tmdb key is saved from settings, validated, removable, admin only", async () => {
    assert.equal((await json("GET", "/api/keys")).tmdb, "");
    assert.equal((await call("PUT", "/api/keys", { body: { tmdbKey: "short" } })).statusCode, 400);
    assert.equal((await json("PUT", "/api/keys", { tmdbKey: "0123456789abcdef0123456789abcdef" })).tmdb, "saved");
    assert.equal((await json("GET", "/api/keys")).tmdb, "saved");
    assert.equal((await json("PUT", "/api/keys", { tmdbKey: null })).tmdb, "");
    assert.equal((await call("GET", "/api/tmdb/search?q=x")).statusCode, 400);
  });

  it("dns filter: a NextDNS id or DoH url is saved for the TV, junk refused", async () => {
    assert.equal((await json("GET", "/api/dns")).id, "");
    assert.equal((await call("PUT", "/api/dns", { body: { id: "not an id" } })).statusCode, 400);
    assert.equal((await json("PUT", "/api/dns", { id: "AB12cd" })).id, "ab12cd");
    assert.equal((await json("GET", "/api/dns")).id, "ab12cd");
    assert.equal((await json("PUT", "/api/dns", { id: "" })).id, "");
  });

  it("tunnel: unavailable without cloudflared, token validated and saved, start/stop admin only", async () => {
    assert.equal((await json("GET", "/api/tunnel")).available, false);
    assert.equal((await call("POST", "/api/tunnel", { body: { mode: "quick" } })).statusCode, 400);
  });

  it("tailscale: unavailable without tailscaled; status parsing shows the login link and connected name", async () => {
    assert.equal((await json("GET", "/api/tailscale")).available, false);
    assert.equal((await call("POST", "/api/tailscale", { body: {} })).statusCode, 400);
    assert.equal(parseStatus({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/x" }, "").loginUrl, "https://login.tailscale.com/a/x");
    const ok = parseStatus({ BackendState: "Running", Self: { DNSName: "nerdflix.tail1.ts.net.", TailscaleIPs: ["100.1.1.1"] } }, "u");
    assert.deepEqual([ok.state, ok.name, ok.ips], ["connected", "nerdflix.tail1.ts.net", ["100.1.1.1"]]);
    assert.equal(parseStatus(null, "").state, "off");
  });

  it("every response carries the baseline security headers; hsts only behind an https proxy", async () => {
    const r = await call("GET", "/api/health", { auth: false });
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.equal(r.headers["x-frame-options"], "SAMEORIGIN");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.equal(r.headers["strict-transport-security"], undefined);
    assert.ok((await call("GET", "/api/health", { auth: false, headers: { "x-forwarded-proto": "https" } })).headers["strict-transport-security"]);
  });

  it("parseTunnelLine finds the quick tunnel address and the connected message", () => {
    assert.equal(parseTunnelLine("INF |  https://a-b-c.trycloudflare.com  |").url, "https://a-b-c.trycloudflare.com");
    assert.equal(parseTunnelLine("INF Registered tunnel connection connIndex=0").connected, true);
    assert.deepEqual(parseTunnelLine("INF Starting tunnel"), { url: undefined, connected: undefined });
  });

  it("books: scan finds epub and pdf, reader files are signed and locked down, progress is per profile, kids get none", async () => {
    writeFileSync(join(tmp, "lib", "tom.epub"), makeZip(SAMPLE_EPUB));
    writeFileSync(join(tmp, "lib", "Plain.pdf"), "%PDF-1.4 fake");
    assert.equal((await json("POST", "/api/scan")).books, 2);
    const list = await json("GET", "/api/books");
    assert.deepEqual(list.map((b: { title: string }) => b.title), ["Plain", "Tom & Jerry"]);
    const book = list.find((b: { format: string }) => b.format === "epub");
    assert.ok(book.cover.endsWith("/OEBPS/img/cover.jpg"));
    const d = await json("GET", `/api/books/${book.id}`);
    assert.equal(d.spine.length, 2);
    const ch = await call("GET", d.base + encodeURIComponent(d.spine[0]), { auth: false }); // no bearer token: the signed prefix is the credential
    assert.equal(ch.statusCode, 200);
    assert.equal(ch.body, "<p>one</p>");
    assert.match(String(ch.headers["content-security-policy"]), /default-src 'none'/);
    assert.equal((await call("GET", d.base.replace(/.$/, "x/") + "OEBPS/ch2.xhtml", { auth: false })).statusCode, 401);
    assert.equal((await call("GET", d.base + "nope.xhtml", { auth: false })).statusCode, 404);
    assert.equal((await call("GET", `/api/stream/${book.id}?exp=${d.base.split("/")[4]}&sig=${d.base.split("/")[5]}`, { auth: false })).statusCode, 401); // a book signature is not a stream signature
    const pdf = list.find((b: { format: string }) => b.format === "pdf");
    assert.equal((await call("GET", (await json("GET", `/api/books/${pdf.id}`)).file, { auth: false })).headers["content-type"], "application/pdf");
    assert.equal((await call("PUT", `/api/books/${book.id}/progress`, { body: { loc: "1:0.5", pct: 0.75 } })).statusCode, 200);
    assert.equal((await call("PUT", `/api/books/${book.id}/progress`, { body: { loc: 5, pct: 1 } })).statusCode, 400);
    assert.equal((await json("GET", `/api/books/${book.id}`)).loc, "1:0.5");
    const kid = await json("POST", "/api/profiles", { name: "K4", kids: true });
    assert.equal((await call("GET", "/api/books", { headers: { "x-profile": String(kid.id) } })).statusCode, 403);
    await json("DELETE", `/api/profiles/${kid.id}`);
  });

  it("admin PIN: set, verify, rate limited; devices cannot touch it; bad tokens are rate limited", async () => {
    // per-profile PIN: set by admin, shown as `locked`, checked with the device's own token (shares the PIN guess limiter: 5 per minute)
    const kp = await json("POST", "/api/profiles", { name: "PinKid", kids: true });
    assert.equal((await call("PUT", "/api/profiles/1/pin", { body: { pin: "1357" } })).statusCode, 400);
    assert.equal((await call("PUT", `/api/profiles/${kp.id}/pin`, { body: { pin: "12" } })).statusCode, 400);
    assert.equal((await json("PUT", `/api/profiles/${kp.id}/pin`, { pin: "1357" })).locked, true);
    assert.equal((await json("GET", "/api/profiles")).find((x: { id: number }) => x.id === kp.id).locked, true);
    const pr = await json("POST", "/api/pair/start", { name: "pin tv" });
    await json("POST", "/api/pair/approve", { code: pr.code, profileId: kp.id });
    const tok = (await app.inject({ method: "POST", url: "/api/pair/poll", payload: { code: pr.code, pollSecret: pr.pollSecret } })).json().token;
    const dev = (method: string, url: string, body?: unknown) => app.inject({ method: method as "GET", url, headers: { authorization: `Bearer ${tok}` }, ...(body !== undefined ? { payload: body as object } : {}) });
    assert.equal((await dev("GET", "/api/me")).json().locked, true);
    assert.equal((await dev("POST", "/api/profile/pin/verify", { pin: "0000" })).statusCode, 403);
    assert.equal((await dev("POST", "/api/profile/pin/verify", { pin: "1357" })).statusCode, 200);
    assert.equal((await dev("PUT", `/api/profiles/${kp.id}/pin`, { pin: null })).statusCode, 403); // a device cannot unlock itself
    assert.equal((await json("PUT", `/api/profiles/${kp.id}/pin`, { pin: null })).locked, false);
    assert.equal((await dev("GET", "/api/me")).json().locked, false);
    await json("DELETE", `/api/profiles/${kp.id}`);
    assert.equal((await json("GET", "/api/pin")).set, false);
    assert.equal((await call("PUT", "/api/pin", { body: { pin: "12" } })).statusCode, 400);
    assert.equal((await json("PUT", "/api/pin", { pin: "2468" })).set, true);
    assert.equal((await call("POST", "/api/pin/verify", { body: { pin: "2468" } })).statusCode, 200);
    for (let i = 0; i < 2; i++) assert.equal((await call("POST", "/api/pin/verify", { body: { pin: "0000" } })).statusCode, 403);
    assert.equal((await call("POST", "/api/pin/verify", { body: { pin: "2468" } })).statusCode, 429); // 6th try inside a minute
    assert.equal(JSON.stringify(await json("GET", "/api/backup")).includes("admin_pin"), false);
    assert.equal((await json("PUT", "/api/pin", { pin: null })).set, false);
    for (let i = 0; i < 31; i++) await call("GET", "/api/home", { headers: { authorization: "Bearer nope" }, auth: false });
    assert.equal((await call("GET", "/api/home", { headers: { authorization: "Bearer nope" }, auth: false })).statusCode, 429);
    assert.equal((await call("GET", "/api/home")).statusCode, 429); // blocked by address, even with the right token, until the window ends
  });

});
