import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { gzipSync } from "node:zlib";
import { buildApp } from "../src/app.js";
import { HlsManager } from "../src/hls.js";
import { openDb, scan } from "../src/library.js";
import { probeFiles } from "../src/jobs.js";
import { makeZip, NCX_EPUB, SAMPLE_EPUB } from "../src/logic/epubfixture.js";
import { makePdfFixture } from "./pdf-fixture.mjs";
import { makeLongPgsFixture, subtitlePixel, writePgsCue } from "./pgs-fixture.mjs";
// TV-only fields (`presentation`, `spotlightId`, `showKey`, `action`, `target`) postdate the TypeScript reference; compare everything else.
const strip = (v: any): any => Array.isArray(v) ? v.map(strip)
  : v && Object.getPrototypeOf(v) === Object.prototype
    ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "presentation" && k !== "spotlightId" && k !== "showKey" && k !== "action" && k !== "target" && k !== "newEpisodes").map(([k, x]) => [k, strip(x)]))
    : v;
const strictDeepEqual = assert.deepEqual;
assert.deepEqual = ((a: unknown, b: unknown, message?: string) => strictDeepEqual(strip(a), strip(b), message)) as typeof assert.deepEqual;

// Only the Rust server compresses text, so compare the plain responses and their lengths.
const plainFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
  return plainFetch(input, { ...init, headers });
};

const root = mkdtempSync(join(tmpdir(), "nerdflix-parity-"));
const executable = resolve(process.env.NERDFLIX_RUST_BIN ?? join("..", "server-rust", "target", "debug",
  process.platform === "win32" ? "nerdflix-server.exe" : "nerdflix-server"));
const admin = "parity-admin";
const device = "parity-device";
const media = join(root, "media"), web = join(root, "web");
const baselineDb = join(root, "typescript.db"), rustDb = join(root, "rust.db");
const lanBase = "http://nerdflix.test:8080";
let baseline: Awaited<ReturnType<typeof buildApp>> | undefined;
let child: ReturnType<typeof spawn> | undefined;
let db: ReturnType<typeof openDb> | undefined;
let provider: Server | undefined;
try {
  mkdirSync(media);
  cpSync(resolve("../web"), web, { recursive: true });
  const movie = join(media, "The.Fixture.2024.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=teal:s=160x90:r=24",
    "-f", "lavfi", "-i", "sine=frequency=480", "-t", "2", "-c:v", "libx264", "-c:a", "aac", movie]);
  const fixture = openDb(baselineDb);
  try {
    scan(media, fixture, 1_700_000_000_000);
    await probeFiles(fixture);
    fixture.prepare("UPDATE media SET genres = ?, certification = 'PG', rating = 7.5, language = 'en'").run('["Comedy"]');
    fixture.exec("INSERT INTO settings(k,v) VALUES ('stream_key','fixture-shared-signing-key')");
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
  const call = (base: string, path: string, method = "GET", body?: unknown, token: string | null = admin, profile?: number) =>
    fetch(base + path, {
      method, headers: { ...(profile ? { "x-profile": String(profile) } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(25_000),
    });
  const document = async (base: string, path: string, method = "GET") => {
    const response = await call(base, path, method);
    assert.equal(response.status, 200, method + " " + path);
    return response.json();
  };
  let compared = 0;
  const compare = async (path: string, method = "GET", body?: unknown, token: string | null = admin, profile?: number) => {
    const [old, rust] = await Promise.all([call(tsBase, path, method, body, token, profile), call(rustBase, path, method, body, token, profile)]);
    assert.equal(rust.status, old.status, `${method} ${path} status`);
    const data = await rust.json();
    const expected = await old.json();
    // The fixture is an untagged, reachable, private playlist with no viewing history.
    // Assert the additional Rust fields as well as every field supplied by the reference.
    if (path === "/api/live/sources" && method === "POST") {
      Object.assign(expected, { vpn: false, publicStreams: false });
    } else if (/^\/api\/(v1\/)?live\/channels$/.test(path)) {
      for (const channel of expected) Object.assign(channel, { country: null, lang: null, available: true });
    } else if (path.startsWith("/api/v1/live/guide?")) {
      Object.assign(expected, { countries: [], langs: [], recent: [] });
      for (const channel of expected.channels) Object.assign(channel, { country: null, lang: null, available: 1 });
    }
    assert.deepEqual(data, expected, `${method} ${path} body`);
    compared++;
    return data;
  };
  // These additions postdate the TypeScript reference. Pin their exact operations and
  // access requirements, then compare the entire shared document including metadata.
  const additions: Record<string, string[]> = {
    "/connect/discover": ["post"], "/connect/control": ["post"],
    "/connect/devices": ["get"], "/connect/status": ["get"], "/connect/poll": ["post"], "/connect/send": ["post"],
    "/profile/bookmarks": ["get", "put"], "/profile/langs": ["get", "put"],
    "/profile/navigation": ["get", "put"], "/profile/look": ["get", "put"], "/profile/tv-open": ["get", "post"],
    "/profile/switch": ["get", "post"], "/live/check": ["post"], "/vpn": ["delete", "get", "put"], "/vpn/test": ["post"],
    "/web/search": ["get"], "/web/sources": ["get", "post"],
    "/web/sources/{id}": ["delete", "put"], "/web/sources/{id}/refresh": ["post"],
    "/web/sources/{id}/items": ["get"], "/web/sources/{id}/kinds": ["get"],
    "/web/{id}": ["get"], "/web/{id}/playback": ["post"], "/web/{id}/save": ["post"],
    "/web/saves": ["get"], "/web/saves/{id}": ["delete"], "/web/saves/{id}/retry": ["post"],
    "/media/{id}/copy": ["get"], "/copy/{id}": ["get"], "/copies": ["post"], "/copies/servers": ["get", "put"],
    "/webart/{file}": ["get"], "/stream/live/{id}/channel.ts": ["get"],
    "/stream/{id}/mp4/{ticket}": ["get"],
    "/version": ["get"], "/trash": ["get"], "/trash/{id}": ["delete"], "/trash/{id}/restore": ["post"],
    "/requests": ["get", "post"], "/requests/{id}": ["delete", "put"],
    "/alerts": ["get"], "/alerts/seen": ["post"], "/upcoming": ["get"], "/media/{id}/rating": ["put"],
    "/media/{id}/captions": ["get", "post"], "/media/{id}/captions/{track}": ["delete"], "/captions/provider": ["get", "put"],
    "/together": ["post"], "/together/{code}": ["get", "put"],
    "/agents/pair/start": ["post"], "/agents/pair/approve": ["post"],
  };
  const apiSpec = async (base: string) => {
    const response = await call(base, "/api/openapi.json", "GET", undefined, null);
    assert.equal(response.status, 200);
    const spec = await response.json();
    if (base === rustBase) for (const [path, methods] of Object.entries(additions)) {
      const key = "/api/v1" + path;
      const operations = spec.paths[key];
      assert.deepEqual(Object.keys(operations ?? {}).sort(), methods, key);
      const publicRoute = path.startsWith("/stream/") || path.startsWith("/webart/") || path === "/copy/{id}" || path === "/agents/pair/start";
      for (const method of methods) {
        assert.deepEqual(operations[method].security, publicRoute ? [] : [{ bearer: [] }], method + " " + key);
      }
      delete spec.paths[key];
    }
    return spec;
  };
  const [oldSpec, rustSpec] = await Promise.all([apiSpec(tsBase), apiSpec(rustBase)]);
  const apiMethods = (spec: typeof oldSpec) => {
    return Object.entries(spec.paths as Record<string, Record<string, unknown>>).flatMap(([path, methods]) =>
      Object.keys(methods).map(method => `${method.toUpperCase()} ${path.replace(/\{[^}]+\}/g, "{}")}`),
    ).sort();
  };
  const [oldMethods, rustMethods] = [apiMethods(oldSpec), apiMethods(rustSpec)];
  assert.deepEqual(rustMethods, oldMethods, "registered API methods");
  const inventory = readFileSync(resolve("../docs/rust-port/routes.csv"), "utf8").trim().split(/\r?\n/).slice(1)
    .map(line => line.split(","));
  const expected = inventory.filter(([, method, path]) => path.startsWith("/api/") && method !== "HEAD")
    .map(([, method, path]) => method + " " + path.replace(/^\/api\//, "/api/v1/").replace(/:\w+|\*/g, "{}")).sort();
  assert.deepEqual(oldMethods, expected, "route inventory drift");
  assert.deepEqual(inventory.filter(([, , path]) => path.startsWith("/agent-relay/")).map(([, method, path]) => method + " " + path).sort(),
    ["GET /agent-relay/:key/:id/*", "HEAD /agent-relay/:key/:id/*"]);
  const statefulHeadFixtures = new Set([
    "/api/hls/:sid/:name", "/api/subtitles/:id/:file", "/api/art/:id", "/api/music/albums/:key",
    "/api/podcasts/episodes/:id/audio", "/api/media/:id/trickplay", "/api/trickplay/:id", "/api/download/:id",
    "/api/photofile/:id/:exp/:sig/:size", "/api/comicfile/:id/:exp/:sig/:page", "/api/bookfile/:id/:exp/:sig/*", "/api/gamefile/:id/:exp/:sig",
  ]);
  for (const [, method, path] of inventory) {
    const isApi = path.startsWith("/api/");
    if (path.startsWith("/agent-relay/") || statefulHeadFixtures.has(path) || (isApi && method !== "HEAD")) continue;
    const paths = isApi ? [path, "/api/v1/" + path.slice(5)] : [path];
    for (const url of paths) {
      const [before, after] = await Promise.all([tsBase, rustBase].map(base =>
        call(base, url, method, undefined, path === "/api/home" ? admin : null)));
      for (const result of [before, after]) {
        assert.equal(result.status, 200, method + " " + url);
        if (!isApi) assert.equal(result.headers.get("cache-control"), "no-cache");
      }
      assert.equal(after.headers.get("content-type")?.split(";")[0], before.headers.get("content-type")?.split(";")[0], url);
      assert.deepEqual(await after.arrayBuffer(), await before.arrayBuffer(), method + " " + url);
      compared++;
    }
  }
  const compareStatic = async (method: string, path: string, status: number) => {
    const [before, after] = await Promise.all([tsBase, rustBase].map(base => fetch(base + path, {
      method, redirect: "manual", signal: AbortSignal.timeout(5000),
    })));
    const description = method + " " + path;
    assert.equal(before.status, status, description + " reference status");
    assert.equal(after.status, status, description + " status");
    for (const header of ["content-type", "content-length", "cache-control", "location", "etag", "last-modified"]) {
      assert.equal(after.headers.get(header), before.headers.get(header), description + " " + header);
    }
    assert.deepEqual(await after.arrayBuffer(), await before.arrayBuffer(), description + " bytes");
    compared++;
  };
  const assets = readdirSync(web, { recursive: true, withFileTypes: true });
  for (const asset of assets.filter(entry => entry.isFile())) {
    const path = relative(web, join(asset.parentPath, asset.name)).split(sep).map(encodeURIComponent).join("/");
    for (const method of ["GET", "HEAD"]) await compareStatic(method, "/" + path, 200);
  }
  const extraStaticTypes = [
    "mjs", "map", "svg", "manifest", "webmanifest", "xml", "rss", "wasm", "ico", "avif", "webp",
    "woff", "woff2", "ttf", "otf", "vtt", "srt", "csv", "md", "opus", "m4a", "m3u8", "ts",
    "wav", "flac", "mp4", "webm", "pdf", "epub", "zip", "gz", "zzznerdflix",
  ];
  mkdirSync(join(web, "static-fixtures"));
  for (const extension of extraStaticTypes) {
    const filename = "fixture." + extension;
    writeFileSync(join(web, "static-fixtures", filename), "Static extension fixture: " + extension + "\n");
    for (const method of ["GET", "HEAD"]) await compareStatic(method, "/static-fixtures/" + filename, 200);
  }
  for (const method of ["GET", "HEAD"]) {
    await compareStatic(method, "/missing-static-fixture?q=1", 404);
    await compareStatic(method, "/vendor", 404);
    await compareStatic(method, "/vendor/", 404);
  }
  await compareStatic("POST", "/app.js", 404);
  console.log("Static files matched exact GET and HEAD headers and missing-route responses");

  for (const path of ["/", "/app.js", "/app.css", "/sw.js", "/shared/home.json"]) {
    const assets = await Promise.all([tsBase, rustBase].map(async base => {
      const fresh = await call(base, path, "GET", undefined, null);
      assert.equal(fresh.status, 200, path);
      assert.equal(fresh.headers.get("cache-control"), "no-cache", path);
      const modified = fresh.headers.get("last-modified");
      assert.ok(modified && Number.isFinite(Date.parse(modified)), path + " modification time");
      const etag = fresh.headers.get("etag");
      assert.ok(etag?.startsWith('W/"'), path + " weak entity tag");
      const bytes = await fresh.arrayBuffer();
      const head = await call(base, path, "HEAD", undefined, null);
      assert.equal(head.status, 200, path);
      for (const header of ["cache-control", "content-type", "etag", "last-modified"]) {
        assert.equal(head.headers.get(header), fresh.headers.get(header), path + " " + header);
      }
      assert.equal(Number(head.headers.get("content-length")), bytes.byteLength, path);
      assert.equal((await head.arrayBuffer()).byteLength, 0, path);
      for (const method of ["GET", "HEAD"]) {
        const cases = [
          { name: "date", status: 304, headers: { "if-modified-since": modified } },
          { name: "tag", status: 304, headers: { "if-none-match": etag } },
          { name: "strong equivalent in a list", status: 304, headers: { "if-none-match": '"stale", ' + etag.slice(2) } },
          { name: "any current asset", status: 304, headers: { "if-none-match": "*" } },
          { name: "stale tag takes precedence over date", status: 200, headers: { "if-none-match": '"stale"', "if-modified-since": modified } },
          { name: "forced reload", status: 200, headers: { "if-none-match": etag, "if-modified-since": modified, "cache-control": "no-cache" } },
          { name: "tag takes precedence over range", status: 304, headers: { "if-none-match": etag, range: "bytes=1-3" } },
          { name: "tag takes precedence over unsatisfiable range", status: 304, headers: { "if-none-match": etag, range: "bytes=99999999-" } },
        ];
        for (const { name, status, headers } of cases) {
          const requestHeaders = new Headers({ "cache-control": "max-age=0" });
          for (const [key, value] of Object.entries(headers)) {
            if (value !== undefined) requestHeaders.set(key, value);
          }
          const result = await fetch(base + path, { method, headers: requestHeaders, signal: AbortSignal.timeout(5000) });
          const description = method + " " + path + " " + name;
          assert.equal(result.status, status, description);
          assert.equal(result.headers.get("cache-control"), "no-cache", description);
          assert.equal(result.headers.get("etag"), etag, description);
          assert.equal(result.headers.get("last-modified"), modified, description);
          const received = await result.arrayBuffer();
          if (status === 304 || method === "HEAD") assert.equal(received.byteLength, 0, description);
          else assert.deepEqual(received, bytes, description);
        }
      }
      return { bytes, etag };
    }));
    assert.deepEqual(assets[0].bytes, assets[1].bytes, path + " static asset bytes");
    assert.equal(assets[1].etag, assets[0].etag, path + " static asset entity tag");
    compared += 18;
  }

  const revisionDir = join(web, "static-cache-fixture");
  mkdirSync(revisionDir);
  writeFileSync(join(revisionDir, "index.html"), "<!doctype html><title>Fixture directory</title>");
  for (const method of ["GET", "HEAD"]) {
    await compareStatic(method, "/static-cache-fixture?view=1", 404);
    await compareStatic(method, "/static-cache-fixture/?view=1", 200);
  }
  const revisionFile = join(revisionDir, "asset name.txt");
  const revisionUrl = "/static-cache-fixture/asset%20name.txt";
  const setRevision = (body: string, mtime: number) => {
    writeFileSync(revisionFile, body);
    utimesSync(revisionFile, mtime, mtime);
  };
  setRevision("first version", 1711111111.1);
  const [beforeRevision, afterRevision] = await Promise.all([tsBase, rustBase].map(async base => {
    const result = await call(base, revisionUrl, "GET", undefined, null);
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "first version");
    return { etag: result.headers.get("etag"), modified: result.headers.get("last-modified") };
  }));
  assert.deepEqual(afterRevision, beforeRevision);
  assert.ok(beforeRevision.etag && beforeRevision.modified);
  const { etag: revisionTag, modified: revisionDate } = beforeRevision;
  const staleDate = "Sat, 01 Jan 2000 00:00:00 GMT";
  const partial = "bytes=1-3";
  const preconditions: { name: string; status: number; headers: Record<string, string>; contentRange?: string }[] = [
    { name: "matching If-Match", status: 200, headers: { "if-match": revisionTag } },
    { name: "matching item in an If-Match list", status: 200, headers: { "if-match": '"stale", ' + revisionTag.slice(2) } },
    { name: "wildcard If-Match", status: 200, headers: { "if-match": "*" } },
    { name: "stale If-Match before freshness", status: 412, headers: { "if-match": '"stale"', "if-none-match": revisionTag } },
    { name: "stale If-Unmodified-Since", status: 412, headers: { "if-unmodified-since": staleDate } },
    { name: "fresh If-Unmodified-Since", status: 200, headers: { "if-unmodified-since": revisionDate } },
    { name: "weak tag If-Range", status: 206, headers: { "if-range": revisionTag, range: partial }, contentRange: "bytes 1-3/13" },
    { name: "current date If-Range", status: 206, headers: { "if-range": revisionDate, range: partial }, contentRange: "bytes 1-3/13" },
    { name: "strong spelling of a weak If-Range tag", status: 200, headers: { "if-range": revisionTag.slice(2), range: partial } },
    { name: "stale tag If-Range", status: 200, headers: { "if-range": '"stale"', range: partial } },
    { name: "stale date If-Range", status: 200, headers: { "if-range": staleDate, range: partial } },
    { name: "invalid If-Range", status: 200, headers: { "if-range": "invalid", range: partial } },
    { name: "stale If-Range ignores unsatisfiable range", status: 200, headers: { "if-range": '"stale"', range: "bytes=100-" } },
    { name: "fresh If-Range preserves unsatisfiable range", status: 416, headers: { "if-range": revisionTag, range: "bytes=100-" }, contentRange: "bytes */13" },
  ];
  for (const method of ["GET", "HEAD"]) {
    for (const { name, status, headers, contentRange } of preconditions) {
      const [original, candidate] = await Promise.all([tsBase, rustBase].map(async base => {
        const response = await fetch(base + revisionUrl, {
          method, headers: { "cache-control": "max-age=0", ...headers }, signal: AbortSignal.timeout(5000),
        });
        const description = method + " " + name;
        assert.equal(response.status, status, description + " status");
        assert.equal(response.headers.get("content-range"), contentRange ?? null, description);
        assert.equal(response.headers.get("etag"), status < 400 ? revisionTag : null, description);
        const body = await response.text();
        if (method === "HEAD") assert.equal(body, "", description);
        else if (status === 200) assert.equal(body, "first version", description);
        else if (status === 206) assert.equal(body, "irs", description);
        return {
          body,
          contentLength: response.headers.get("content-length"),
          contentType: response.headers.get("content-type"),
          cacheControl: response.headers.get("cache-control"),
        };
      }));
      assert.deepEqual(candidate, original, method + " " + name + " response");
      compared++;
    }
  }
  console.log("Static GET and HEAD matched If-Match, If-Unmodified-Since and conditional byte ranges");
  setRevision("newer version", 1711111111.7);
  for (const base of [tsBase, rustBase]) {
    const result = await fetch(base + revisionUrl, { headers: {
      "if-none-match": beforeRevision.etag,
      "if-modified-since": beforeRevision.modified,
      "cache-control": "max-age=0",
    }, signal: AbortSignal.timeout(5000) });
    assert.equal(result.status, 200, "an edit within the same second invalidates the old tag");
    assert.equal(result.headers.get("last-modified"), beforeRevision.modified);
    assert.notEqual(result.headers.get("etag"), beforeRevision.etag);
    assert.equal(await result.text(), "newer version");
    const missing = await fetch(base + revisionUrl + ".missing", { headers: {
      "if-none-match": "*", "cache-control": "max-age=0",
    }, signal: AbortSignal.timeout(5000) });
    assert.equal(missing.status, 404, "a wildcard does not match a missing asset");
    await missing.arrayBuffer();
  }
  setRevision("third version", 1711111111.9998);
  for (const base of [tsBase, rustBase]) {
    const result = await fetch(base + revisionUrl, { headers: {
      "if-modified-since": beforeRevision.modified, "cache-control": "max-age=0",
    }, signal: AbortSignal.timeout(5000) });
    assert.equal(result.status, 200, "a rounded modification time crosses into the next second");
    assert.equal(result.headers.get("last-modified"), new Date(1711111112_000).toUTCString());
    assert.equal(await result.text(), "third version");
  }
  compared += 4;
  console.log("Static GET and HEAD matched entity tags, revalidation and same-second replacement");
  for (const prefix of ["/api", "/api/v1"]) {
    for (const path of ["/media/1", "/history", "/continue", "/watchlist"]) {
      for (const token of [null, admin]) {
        const [before, after] = await Promise.all([tsBase, rustBase].map(base =>
          call(base, prefix + path, "HEAD", undefined, token)));
        for (const result of [before, after]) {
          assert.equal(result.status, token ? 200 : 401, "HEAD " + prefix + path);
          assert.equal(result.headers.get("content-type")?.split(";")[0], "application/json");
          assert.equal((await result.arrayBuffer()).byteLength, 0);
        }
        compared++;
      }
    }
  }
  assert.deepEqual(rustSpec, oldSpec, "shared OpenAPI document");
  compared++;
  for (const path of routes) await compare(path);
  const layout = JSON.parse(readFileSync(join(web, "shared", "home.json"), "utf8"));
  const compareHome = async (profile?: number) => {
    let result;
    for (const prefix of ["/api", "/api/v1"]) {
      const homes = await Promise.all([tsBase, rustBase].map(async base => {
        const response = await call(base, prefix + "/home", "GET", undefined, admin, profile);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/);
        const home = await response.json();
        assert.deepEqual(home.layout, layout, "Home layout matches the canonical asset");
        const { disk, ...stats } = home.stats;
        // Free space can change between requests on the same filesystem.
        assert.ok(Number.isFinite(disk.free) && disk.free >= 0 && disk.free <= disk.total);
        return { ...home, stats: { ...stats, diskTotal: disk.total } };
      }));
      assert.deepEqual(homes[1], homes[0], prefix + " Home body");
      assert.deepEqual(homes[1], result ?? homes[1], "versioned Home matches default Home");
      result = homes[1];
      compared++;
    }
    return result!;
  };
  const initialHome = await compareHome();
  assert.deepEqual(initialHome.movies.map(({ id }: { id: number }) => id), [1]);
  assert.deepEqual(initialHome.continueWatching, []);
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
  const adultHome = await compareHome();
  assert.equal(adultHome.continueWatching[0].progress.pos, 42);
  const restrictedHome = await compareHome(2);
  assert.equal(restrictedHome.stats.items, 0);
  for (const row of ["movies", "shows", "recentlyAdded", "because", "history", "continueWatching", "continueExtras"]) {
    assert.deepEqual(restrictedHome[row], [], row);
  }
  for (const base of [tsBase, rustBase]) {
    for (const prefix of ["/api", "/api/v1"]) {
      const asset = await call(base, "/shared/home.json", "GET", undefined, null);
      assert.equal(asset.status, 200);
      assert.equal(asset.headers.get("cache-control"), "no-cache");
      assert.deepEqual(await asset.json(), layout);
      const collections = await call(base, prefix + "/collections", "GET", undefined, admin, 2);
      assert.equal(collections.status, 200);
      assert.deepEqual(await collections.json(), []);
      const denied = await call(base, prefix + "/collections/1/items", "POST", { ids: [99] }, admin, 2);
      assert.equal(denied.status, 403);
    }
  }
  await compare("/api/collections");
  assert.equal((await (await call(rustBase, "/api/collections")).json())[0].items[0].id, 1);

  await compare("/api/invites", "POST", { profileId: 999, maxUses: 1 });
  for (const [prefix, otherPrefix] of [["/api", "/api/v1"], ["/api/v1", "/api"]]) {
    const exerciseInvite = async (base: string) => {
      const created = await call(base, prefix + "/invites", "POST", {
        profileId: 2, label: "One-device fixture", hours: 1, maxUses: 1,
      });
      assert.equal(created.status, 200);
      const { id, code, expires, maxUses } = await created.json();
      assert.ok(typeof code === "string" && code.length >= 20);
      assert.ok(expires > Date.now());
      assert.equal(maxUses, 1);
      const path = otherPrefix + "/invites/redeem";
      const redeem = () => call(base, path, "POST", { code, name: "Invited fixture" }, null);
      const results = await Promise.all([redeem(), redeem()]);
      assert.deepEqual(results.map(response => response.status).sort(), [200, 404]);
      const { token } = await results.find(response => response.ok)!.json();
      assert.ok(typeof token === "string" && token.length >= 32);
      await results.find(response => !response.ok)!.arrayBuffer();

      const me = await call(base, otherPrefix + "/me", "GET", undefined, token);
      assert.equal(me.status, 200);
      const identity = await me.json();
      assert.equal(identity.profile, 2);
      const denied = await call(base, otherPrefix + "/collections/1/items", "POST", { ids: [99] }, token);
      assert.equal(denied.status, 403);
      await denied.arrayBuffer();
      const listing = await call(base, prefix + "/invites");
      assert.equal(listing.status, 200);
      const entry = (await listing.json()).find((invite: { id: number }) => invite.id === id);
      assert.equal(entry.uses, 1);
      assert.equal(entry.profileId, 2);

      const revoked = await call(base, otherPrefix + "/invites/" + id, "DELETE");
      assert.equal(revoked.status, 200);
      assert.deepEqual(await revoked.json(), { ok: true });
      const revokedMe = await call(base, prefix + "/me", "GET", undefined, token);
      assert.equal(revokedMe.status, 401);
      await revokedMe.arrayBuffer();
      const after = await call(base, prefix + "/invites");
      assert.equal(after.status, 200);
      assert.deepEqual(await after.json(), []);
      return identity;
    };
    const [reference, candidate] = await Promise.all([exerciseInvite(tsBase), exerciseInvite(rustBase)]);
    assert.deepEqual(candidate, reference, "invited device identity");
    compared += 7;
  }

  await Promise.all([tsBase, rustBase].map(async (base) => {
    const response = await call(base, "/api/v1/invites", "POST", {
      profileId: 2, label: "Expired fixture", maxUses: 2,
    });
    assert.equal(response.status, 200);
    const invite = await response.json();
    const connection = openDb(base === tsBase ? baselineDb : rustDb);
    try {
      assert.equal(connection.prepare("UPDATE invites SET expires = ? WHERE id = ?")
        .run(Date.now() - 60_000, invite.id).changes, 1);
      const before = connection.prepare("SELECT count(*) AS count FROM devices").get();
      const redemption = await call(base, "/api/invites/redeem", "POST", { code: invite.code }, null);
      assert.equal(redemption.status, 404);
      assert.deepEqual(await redemption.json(), { error: "this invite is invalid, expired or already used" });
      assert.deepEqual(connection.prepare("SELECT count(*) AS count FROM devices").get(), before);
      assert.equal(connection.prepare("SELECT uses FROM invites WHERE id = ?").get(invite.id)?.uses, 0);
    } finally {
      connection.close();
    }
    const removed = await call(base, "/api/invites/" + invite.id, "DELETE");
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { ok: true });
  }));
  compared += 3;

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

  const movieBytes = readFileSync(movie);
  const size = movieBytes.length;
  const ranges = [
    { header: "bytes=0-15", status: 206, start: 0, end: 15 },
    { header: "bytes=12-", status: 206, start: 12, end: size - 1 },
    { header: "bytes=-16", status: 206, start: size - 16, end: size - 1 },
    { header: "bytes=-" + (size + 16), status: 206, start: 0, end: size - 1 },
    { header: "bytes=" + (size - 16) + "-" + (size + 16), status: 206, start: size - 16, end: size - 1 },
    { header: "bytes=-0", status: 416 },
    { header: "bytes=" + size + "-", status: 416 },
    { header: "bytes=16-12", status: 416 },
    { header: "bytes=-", status: 200, start: 0, end: size - 1 },
  ];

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
      { kind: "admin", id: 1, profile: 1, profileName: "Admin", profileKids: false, locked: false,
        // Postdates the TypeScript reference: tells a TV to ask for the PIN set earlier in this run.
        ...(base === rustBase ? { adminPin: true } : {}) });

    for (const prefix of ["/api", "/api/v1"]) {
      const path = prefix + "/handoff";
      const expected = { itemId: 1, pos: 17.25 };
      assert.equal((await call(base, path, "POST", { deviceId: 1, ...expected })).status, 200);
      const unauthorized = await call(base, path, "HEAD", undefined, null);
      assert.equal(unauthorized.status, 401);
      assert.equal((await unauthorized.arrayBuffer()).byteLength, 0);
      for (const alias of ["/api/handoff", "/api/v1/handoff"]) {
        const head = await call(base, alias, "HEAD", undefined, approved.token);
        assert.equal(head.status, 200, "HEAD preview of a pending handoff");
        assert.equal(head.headers.get("content-type")?.split(";")[0], "application/json");
        assert.equal(Number(head.headers.get("content-length")), Buffer.byteLength(JSON.stringify(expected)));
        assert.equal((await head.arrayBuffer()).byteLength, 0);
      }
      const take = () => call(base, path, "GET", undefined, approved.token).then(response => response.json());
      assert.deepEqual(await take(), expected, "HEAD preserved the handoff for the device's GET");
      assert.deepEqual(await take(), {}, "the same handoff is delivered once");
    }

    const devicePath = "/api/v1/devices/1";
    const changeRole = async (role: string, credential: string, status: number, expected: object) => {
      const response = await call(base, devicePath, "PUT", { role }, credential);
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), expected);
    };
    const roleForDevice = async () => {
      const response = await call(base, "/api/v1/me", "GET", undefined, approved.token);
      assert.equal(response.status, 200);
      return (await response.json()).kind;
    };
    await changeRole("manager", approved.token, 403, { error: "only the admin token can change this" });
    assert.equal(await roleForDevice(), "admin");
    await changeRole("manager", admin, 200, { ok: true });
    assert.equal(await roleForDevice(), "manager");
    const managed = await call(base, "/api/v1/recordings", "GET", undefined, approved.token);
    assert.equal(managed.status, 200);
    assert.deepEqual(await managed.json(), { recordings: [], rules: [] });
    const backup = await call(base, "/api/v1/backup", "GET", undefined, approved.token);
    assert.equal(backup.status, 403);
    assert.deepEqual(await backup.json(), { error: "admin only" });
    await changeRole("device", admin, 200, { ok: true });
    assert.equal(await roleForDevice(), "device");
    const denied = await call(base, "/api/v1/recordings", "GET", undefined, approved.token);
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: base === rustBase
      ? "recording controls are available to the library manager or hosting device" : "admin only" });
    const reassign = async (profileId: number) => {
      const response = await call(base, devicePath, "PUT", { profileId });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
    };
    const setProfilePin = async (pin: string | null) => {
      const response = await call(base, "/api/profiles/2/pin", "PUT", { pin });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { locked: pin !== null });
    };
    await reassign(2);
    await setProfilePin("1357");
    const locked = await call(base, "/api/me", "GET", undefined, approved.token);
    assert.equal(locked.status, 200);
    const lockedProfile = await locked.json();
    assert.equal(lockedProfile.profile, 2);
    assert.equal(lockedProfile.locked, true);
    const profilePin = "/api/v1/profile/pin/verify";
    const wrong = await call(base, profilePin, "POST", { pin: "2718" }, approved.token);
    assert.equal(wrong.status, 403);
    assert.deepEqual(await wrong.json(), { error: "wrong PIN" });
    const right = await call(base, profilePin, "POST", { pin: "1357" }, approved.token);
    assert.equal(right.status, 200);
    assert.deepEqual(await right.json(), { ok: true });
    await setProfilePin(null);
    await reassign(1);
    await changeRole("admin", admin, 200, { ok: true });
    assert.equal(await roleForDevice(), "admin");

    const direct = await (await call(base, "/api/media/1/playback", "POST", {})).json();
    assert.equal(direct.mode, "direct");
    for (const url of [direct.url, direct.url.replace("/api/", "/api/v1/")]) {
      for (const method of ["GET", "HEAD"]) {
        for (const { header, status, start, end } of ranges) {
          const response = await fetch(base + url, {
            method, headers: { range: header }, signal: AbortSignal.timeout(5000),
          });
          const label = method + " " + header;
          assert.equal(response.status, status, label);
          const bytes = Buffer.from(await response.arrayBuffer());
          if (status === 416) {
            assert.equal(response.headers.get("content-range"), "bytes */" + size, label);
            assert.equal(bytes.length, 0, label);
          } else {
            assert.ok(start !== undefined && end !== undefined);
            assert.equal(response.headers.get("accept-ranges"), "bytes", label);
            assert.equal(response.headers.get("content-length"), String(end - start + 1), label);
            assert.equal(response.headers.get("content-range"), status === 206 ? "bytes " + start + "-" + end + "/" + size : null, label);
            assert.deepEqual(bytes, method === "HEAD" ? Buffer.alloc(0) : movieBytes.subarray(start, end + 1), label);
          }
        }
        const denied = await call(base, url + "a", method, undefined, null);
        assert.equal(denied.status, 401, method + " altered signature");
        if (method === "HEAD") assert.equal((await denied.arrayBuffer()).byteLength, 0);
      }
    }

    const transcode = await (await call(base, "/api/media/1/playback", "POST", { forceTranscode: true })).json();
    assert.equal(transcode.mode, "hls");
    const playlistHead = await call(base, "/api/v1/hls/" + transcode.sid + "/index.m3u8", "HEAD", undefined, null);
    assert.equal(playlistHead.status, 200);
    assert.equal(playlistHead.headers.get("content-type"), "application/vnd.apple.mpegurl");
    assert.equal(playlistHead.headers.get("cache-control"), "no-store");
    assert.equal(playlistHead.headers.get("access-control-allow-origin"), "*");
    assert.equal((await playlistHead.arrayBuffer()).byteLength, 0);
    const playlist = await (await call(base, transcode.url, "GET", undefined, null)).text();
    assert.equal(playlistHead.headers.get("content-length"), String(Buffer.byteLength(playlist)), "HEAD playlist length");
    const segment = playlist.split(/\r?\n/).find(line => /^seg\d{5}\.ts$/.test(line));
    assert.ok(segment, playlist);
    const segmentPath = `/api/hls/${transcode.sid}/${segment}`;
    const segmentHead = await call(base, segmentPath, "HEAD", undefined, null);
    assert.equal(segmentHead.status, 200);
    assert.equal(segmentHead.headers.get("content-type"), "video/mp2t");
    assert.equal(segmentHead.headers.get("access-control-allow-origin"), "*");
    assert.equal((await segmentHead.arrayBuffer()).byteLength, 0);
    const data = await call(base, segmentPath, "GET", undefined, null);
    assert.equal(data.status, 200);
    const bytes = new Uint8Array(await data.arrayBuffer());
    assert.equal(segmentHead.headers.get("content-length"), String(bytes.byteLength), "HEAD segment length");
    assert.equal(bytes[0], 0x47, "MPEG-TS sync byte");
    assert.equal((await call(base, `/api/hls/${transcode.sid}`, "DELETE")).status, 200);
    const deletedHead = await call(base, "/api/v1/hls/" + transcode.sid + "/index.m3u8", "HEAD", undefined, null);
    assert.equal(deletedHead.status, 404);
    assert.equal(deletedHead.headers.get("content-type"), null);
    assert.equal((await deletedHead.arrayBuffer()).byteLength, 0);
    return { ...direct, url: "<signed>" };
  }));
  assert.deepEqual(sessions[0], sessions[1], "direct playback metadata");
  compared += 19 + 4 * (ranges.length + 1);
  await compare("/api/pangolin");
  await compare("/api/pangolin", "PUT", { url: "https://nerdflix.invalid/path" });
  await compare("/api/pangolin", "PUT", { url: "" });
  await compare("/api/webhooks");
  await compare("/api/webhooks", "POST", { url: "http://127.0.0.1/hook", events: ["item.added"] });
  const hookUrl = "https://receiver.example/fixture";
  await compare("/api/v1/webhooks", "POST", { url: hookUrl, events: ["unknown"] });
  const hookIds = await Promise.all([tsBase, rustBase].map(async base => {
    const response = await call(base, "/api/v1/webhooks", "POST", { url: hookUrl, events: ["item.added"] });
    assert.equal(response.status, 200);
    const hook = await response.json();
    assert.match(hook.secret, /^[a-f0-9]{48}$/);
    return hook.id;
  }));
  assert.equal(hookIds[0], hookIds[1]);
  assert.deepEqual(await compare("/api/webhooks"), [{ id: hookIds[0], url: hookUrl, events: "item.added", last_status: null }]);
  assert.deepEqual(await compare("/api/v1/webhooks/" + hookIds[0], "DELETE"), { ok: true });
  assert.deepEqual(await compare("/api/v1/webhooks"), []);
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
    const currentAgent = async () => {
      const agents = await (await call(base, "/api/agents")).json();
      const agent = agents.find((agent: { id: number }) => agent.id === id);
      assert.ok(agent, "the disposable agent exists");
      return agent;
    };
    const headPoll = (path: string, credential?: string) => fetch(base + path, {
      method: "HEAD", headers: credential ? { authorization: `Bearer ${credential}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    const checkAgentHead = async (expectedStatus: number, credential?: string) => {
      for (const path of ["/api/agent/poll", "/api/v1/agent/poll"]) {
        const response = await headPoll(path, credential);
        assert.equal(response.status, expectedStatus, "HEAD " + path);
        assert.equal((await response.arrayBuffer()).byteLength, 0);
      }
    };
    await checkAgentHead(401);
    await checkAgentHead(204, token);
    assert.equal((await currentAgent()).lastSeen, null, "HEAD did not update lastSeen");
    assert.equal((await currentAgent()).online, false, "HEAD did not make the agent online");
    const poll = call(base, "/api/agent/poll", "GET", undefined, token);
    for (let attempt = 0; attempt < 30; attempt++) {
      const agent = await currentAgent();
      if (agent.online) break;
      assert.ok(attempt < 29, "agent appeared online");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const lastSeen = (await currentAgent()).lastSeen;
    assert.ok(lastSeen, "GET renewed the agent's lastSeen");
    await checkAgentHead(204, token);
    assert.equal((await currentAgent()).lastSeen, lastSeen, "HEAD did not renew the active agent's lastSeen");
    const folders = call(base, `/api/agents/${id}/folders`);
    const pollResult = await poll;
    assert.equal(pollResult.status, 200, "HEAD did not replace the agent's waiting GET");
    const job = await pollResult.json();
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
      if (index !== 0) assert.equal(partial.headers.get("cache-control"), "no-cache");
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
      if (index !== 0) assert.equal(head.headers.get("cache-control"), "no-cache");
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
  compared += 18;
  console.log("HEAD preserved playback handoffs, agent presence and the waiting work poll across both API prefixes");
  await compare("/api/agents");
  cpSync(movie, join(media, "Another.Fixture.2025.mp4"));
  const epubFont = process.env.NERDFLIX_TEST_EPUB_FONT;
  const narration = join(root, "epub-voice.wav");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.4", "-c:a", "pcm_s16le", narration]);
  const epubAssets = [
    { name: "OEBPS/Styles/reader 100%.css", kind: "text/css; charset=utf-8", data: "@font-face { font-family: FixtureReader; src: url('../Fonts/reader.ttf'); } p { color: #173755; font-family: FixtureReader; }" },
    { name: "OEBPS/Fonts/café.woff2", kind: "font/woff2", data: "fixture font bytes" },
    { name: "OEBPS/Audio/voice.wav", kind: "audio/wav", data: readFileSync(narration) },
    { name: "OEBPS/Audio/voice.mp3", kind: "audio/mpeg", data: "fixture MP3 bytes" },
    { name: "OEBPS/Audio/narration.m4a", kind: "audio/mp4", data: "fixture audio MP4 bytes" },
    { name: "OEBPS/Video/sample.mp4", kind: "video/mp4", data: "fixture video MP4 bytes" },
    { name: "OEBPS/Video/sample.webm", kind: "video/webm", data: "fixture WebM bytes" },
    { name: "OEBPS/extra.unknown", kind: "application/octet-stream", data: "fixture attachment" },
  ];
  if (epubFont) epubAssets.push({ name: "OEBPS/Fonts/reader.ttf", kind: "font/ttf", data: readFileSync(epubFont) });
  writeFileSync(join(media, "fixture.epub"), makeZip({ ...SAMPLE_EPUB,
    "OEBPS/ch2.xhtml": `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Reader resources</title>
      <link rel="stylesheet" href="Styles/reader%20100%25.css" /></head><body>
      <p id="resource-sample">Chapter resources</p><audio controls="controls" preload="auto" src="Audio/voice.wav"></audio>
      </body></html>`,
    ...Object.fromEntries(epubAssets.map(asset => [asset.name, asset.data])),
  }));
  await compare("/api/scan", "POST");
  await compare("/api/search?q=another");
  await compare("/api/media/1/chapters");
  await compare("/api/media/1/lyrics");
  await compare("/api/dns", "PUT", { id: "ABCDEF" });
  await compare("/api/dns");
  await compare("/api/keys");
  for (const prefix of ["/api", "/api/v1"]) {
    const path = prefix + "/media/1/rename";
    assert.deepEqual(await compare(path, "POST", { tmdbId: 0, apply: true }), { error: "bad tmdbId" });
    assert.deepEqual(await compare(path, "POST", { tmdbId: 12, apply: true }), { error: "No TMDB key. Add one in Settings, API keys." });
    assert.ok(existsSync(movie), "the failed rename leaves the media file in place");
  }
  await compare("/api/app/tv");
  await compare("/api/app/phone", "GET", undefined, null);

  const apps = [
    { slug: "tv", filename: "tv.apk", type: "application/vnd.android.package-archive", private: true },
    { slug: "phone", filename: "phone.apk", type: "application/vnd.android.package-archive", private: false },
    { slug: "desktop", filename: "desktop.exe", type: "application/vnd.microsoft.portable-executable", private: false },
  ];
  for (const app of apps) {
    const bytes = Buffer.from("Disposable update artifact for " + app.slug);
    const manifest = app.slug === "desktop"
      ? { version: "1.2.3", sha256: createHash("sha256").update(bytes).digest("hex") }
      : { versionCode: 123, versionName: "1.2.3" };
    for (const data of ["ts-data", "rs-data"]) {
      const directory = join(root, data, "apps");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, app.slug + ".json"), JSON.stringify(manifest, null, 2));
      writeFileSync(join(directory, app.filename), bytes);
    }
    for (const prefix of ["/api", "/api/v1"]) {
      const account = app.private ? admin : null;
      const url = prefix + "/app/" + app.filename;
      assert.deepEqual(await compare(prefix + "/app/" + app.slug, "GET", undefined, account), manifest);
      if (app.private) {
        for (const path of [prefix + "/app/" + app.slug, url]) {
          await compare(path, "GET", undefined, null);
        }
      }
      for (const method of ["GET", "HEAD"]) {
        for (const base of [tsBase, rustBase]) {
          const result = await call(base, url, method, undefined, account);
          assert.equal(result.status, 200, method + " " + url);
          assert.equal(result.headers.get("content-type"), app.type);
          assert.equal(result.headers.get("content-length"), String(bytes.length));
          assert.equal(result.headers.get("x-content-type-options"), "nosniff");
          assert.deepEqual(Buffer.from(await result.arrayBuffer()), method === "GET" ? bytes : Buffer.alloc(0));
        }
        compared++;
      }
    }
  }

  const books = await Promise.all([tsBase, rustBase].map(async base => {
    const list = await (await call(base, "/api/books")).json();
    assert.equal(list[0].title, "Tom & Jerry");
    const book = await (await call(base, "/api/books/" + list[0].id)).json();
    const chapter = await call(base, book.base + book.spine[0], "GET", undefined, null);
    assert.equal(chapter.status, 200);
    assert.match(chapter.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const chapterText = await chapter.text();
    assert.equal(chapterText, "<p>one</p>");
    assert.equal((await call(base, book.base.replace(/\w\/$/, "X/") + book.spine[0], "GET", undefined, null)).status, 401);
    for (const prefix of ["/api/", "/api/v1/"]) {
      const path = (book.base + book.spine[0]).replace("/api/", prefix);
      const head = await call(base, path, "HEAD", undefined, null);
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      assert.equal(head.headers.get("content-length"), String(Buffer.byteLength(chapterText)));
      assert.equal(head.headers.get("content-type"), chapter.headers.get("content-type"));
      assert.equal(head.headers.get("content-security-policy"), chapter.headers.get("content-security-policy"));
      const absent = await call(base, book.base.replace("/api/", prefix) + "missing.xhtml", "HEAD", undefined, null);
      assert.equal(absent.status, 404);
      assert.equal(await absent.text(), "");
      for (const asset of epubAssets) {
        const member = asset.name.split("/").map(encodeURIComponent).join("/");
        const url = (book.base + member).replace("/api/", prefix);
        for (const method of ["GET", "HEAD"]) {
          const response = await call(base, url, method, undefined, null);
          assert.equal(response.status, 200, `${method} EPUB member ${asset.name}`);
          assert.equal(response.headers.get("content-type"), asset.kind, `EPUB MIME type for ${asset.name}`);
          assert.equal(response.headers.get("content-length"), String(Buffer.byteLength(asset.data)));
          assert.equal(response.headers.get("content-security-policy"), head.headers.get("content-security-policy"));
          assert.deepEqual(Buffer.from(await response.arrayBuffer()), method === "GET" ? Buffer.from(asset.data) : Buffer.alloc(0));
        }
      }
    }
    return { ...book, base: "<signed>", policy: chapter.headers.get("content-security-policy") };
  }));
  assert.deepEqual(books[0], books[1], "EPUB metadata, reading order and table of contents");
  compared += 4 + 4 * epubAssets.length;
  if (epubFont && process.env.NERDFLIX_TEST_EPUB_BROWSER !== "0") {
    const { epubReaderCheck } = await import("./rust-web.mjs");
    await epubReaderCheck([tsBase, rustBase], admin, books[0].id);
  }
  await compare("/api/books/1/progress", "PUT", { loc: "0:0.5", pct: 0.25 });
  await compare("/api/continue/book/1", "DELETE");
  const pdfBytes = makePdfFixture();
  const pdfPath = join(media, "Z Reader PDF.pdf");
  writeFileSync(pdfPath, pdfBytes);
  try {
    await compare("/api/scan", "POST");
    for (const base of [tsBase, rustBase]) {
      const pdf = (await document(base, "/api/books")).find((entry: { format: string }) => entry.format === "pdf");
      assert.ok(pdf);
      const detail = await document(base, `/api/books/${pdf.id}`);
      for (const prefix of ["/api/", "/api/v1/"]) {
        const url = detail.file.replace("/api/", prefix);
        for (const method of ["GET", "HEAD"]) {
          const response = await call(base, url, method, undefined, null);
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("content-type"), "application/pdf");
          assert.equal(response.headers.get("content-length"), String(pdfBytes.length));
          assert.equal(response.headers.get("cache-control"), "private, max-age=3600");
          assert.deepEqual(Buffer.from(await response.arrayBuffer()), method === "GET" ? pdfBytes : Buffer.alloc(0));
        }
      }
      if (process.env.NERDFLIX_TEST_PDF_BROWSER === "1" || (epubFont && process.env.NERDFLIX_TEST_EPUB_BROWSER !== "0")) {
        const { pdfReaderCheck } = await import("./rust-web.mjs");
        await pdfReaderCheck(base, admin, pdf.id, detail.file, pdfBytes);
        console.log("Chrome renewed the rejected PDF link and received the original PDF bytes");
      }
    }
    compared += 4;
  } finally {
    rmSync(pdfPath, { force: true });
  }

  const ncxPath = join(media, "Namespaced Reader.epub");
  writeFileSync(ncxPath, makeZip(NCX_EPUB));
  try {
    await compare("/api/scan", "POST");
    for (const prefix of ["/api", "/api/v1"]) {
      for (const base of [tsBase, rustBase]) {
        const listing = await document(base, prefix + "/books");
        const entry = listing.find((book: { title: string }) => book.title === "Namespaced & ordered");
        assert.ok(entry, "the namespaced EPUB retains its title during scanning");
        assert.equal(entry.author, "B. Writer");
        const detail = await document(base, prefix + "/books/" + entry.id);
        assert.deepEqual(detail.spine, ["OEBPS/ch2.xhtml", "OEBPS/ch 1.xhtml"]);
        assert.deepEqual(detail.toc, [
          { title: "Opening", href: "OEBPS/ch2.xhtml" },
          { title: "Nested & linked", href: "OEBPS/ch 1.xhtml" },
        ]);
        const chapter = detail.base.replace("/api/", prefix + "/") + detail.spine[0];
        const response = await call(base, chapter, "GET", undefined, null);
        assert.equal(response.status, 200);
        assert.equal(await response.text(), "<p>two</p>");
      }
      compared += 3;
    }
  } finally {
    rmSync(ncxPath, { force: true });
  }
  const gamesCategory = await compare("/api/categories", "POST", { name: "Retro", type: "games" });
  const retro = join(media, "Retro");
  mkdirSync(retro);
  await compare("/api/libraries", "POST", { name: "Retro", path: retro, categoryId: gamesCategory.id });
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
  // Both databases deliberately share the fixture signing key. A rejected old URL now
  // proves a scope difference rather than an unrelated key change during migration.
  const photos = join(media, "Pictures");
  const comics = join(media, "Comics");
  mkdirSync(photos);
  mkdirSync(comics);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=160x90", "-frames:v", "1", join(photos, "red.jpg")]);
  const largePhoto = join(photos, "landscape.png");
  const writePhoto = (color: string, dimensions: string) => execFileSync("ffmpeg", [
    "-v", "error", "-y", "-f", "lavfi", "-i", `color=${color}:s=${dimensions}`,
    "-frames:v", "1", "-threads", "1", largePhoto,
  ]);
  writePhoto("red", "960x540");
  const comicArchive = join(comics, "Fixture Story.cbz");
  const comicZip = makeZip({ "10.jpg": "page ten", "2.jpg": "page two", "1.jpg": "page one" });
  writeFileSync(comicArchive, comicZip);
  for (const [name, type, path] of [["Fixture photos", "photos", photos], ["Fixture comics", "comics", comics]]) {
    const { id } = await compare("/api/categories", "POST", { name, type });
    await compare("/api/libraries", "POST", { name, path, categoryId: id });
  }
  const subtitles = join(root, "fixture.srt");
  writeFileSync(subtitles, "1\n00:00:03,000 --> 00:00:05,000\nFixture subtitle\n");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=160x90:r=12",
    "-f", "lavfi", "-i", "sine=frequency=440", "-f", "lavfi", "-i", "sine=frequency=660",
    "-i", subtitles, "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s",
    "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=fra", "-metadata:s:s:0", "language=eng",
    "-t", "22", "-c:v", "libx264", "-c:a", "aac", "-c:s", "mov_text", join(media, "Long.Fixture.2024.mp4")]);
  await compare("/api/scan", "POST");
  const signedPair = async (label: string, links: (base: string) => Promise<string>, valid = 200, bytes?: string) => {
    const [old, fresh] = await Promise.all([links(tsBase), links(rustBase)]);
    assert.ok(old.startsWith("/api/") && fresh.startsWith("/api/"), label);
    const carried = await call(rustBase, old, "GET", undefined, null);
    assert.equal(carried.status, 401, label + " legacy URL after server switch");
    await carried.arrayBuffer();
    const previous = await call(tsBase, old, "GET", undefined, null);
    const refreshed = await call(rustBase, fresh, "GET", undefined, null);
    assert.equal(previous.status, valid, label + " reference URL");
    assert.equal(refreshed.status, valid, label + " refreshed URL");
    const oldBytes = Buffer.from(await previous.arrayBuffer());
    const freshBytes = Buffer.from(await refreshed.arrayBuffer());
    if (valid === 200) {
      assert.ok(freshBytes.length > 0, label);
      assert.equal(refreshed.headers.get("content-type")?.split(";")[0], previous.headers.get("content-type")?.split(";")[0], label);
      if (bytes !== undefined) {
        assert.equal(oldBytes.toString(), bytes);
        assert.deepEqual(freshBytes, oldBytes);
      }
    }
    return [old, fresh] as const;
  };
  await signedPair("photo", async (base) => {
    const [item] = await document(base, "/api/v1/photos");
    return item.full;
  });
  const photoItems = await Promise.all([tsBase, rustBase].map(base => document(base, "/api/v1/photos") as Promise<{
    title: string; thumb: string; full: string;
  }[]>));
  const largePhotos = photoItems.map(items => items.find(photo => photo.title === "landscape"));
  const smallPhotos = photoItems.map(items => items.find(photo => photo.title === "red"));
  const fetchPhoto = async (base: string, url: string, mime: string) => {
    const response = await call(base, url, "GET", undefined, null);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), mime);
    assert.equal(response.headers.get("cache-control"), "private, max-age=3600");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.headers.get("content-length"), String(bytes.length), `GET ${mime} length`);
    return bytes;
  };
  const imageHead = async (base: string, path: string, status: number, mime?: string, length?: number) => {
    const response = await call(base, path, "HEAD", undefined, null);
    assert.equal(response.status, status, `HEAD ${path.split("/").slice(0, 3).join("/")}`);
    assert.equal((await response.arrayBuffer()).byteLength, 0);
    if (status === 200) {
      assert.equal(response.headers.get("content-type"), mime);
      assert.equal(response.headers.get("content-length"), String(length));
      assert.equal(response.headers.get("cache-control"), "private, max-age=3600");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    }
  };
  const checkThumbnail = (jpeg: Buffer, width: number, height: number, channel: 0 | 2) => {
    const dimensions = execFileSync("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
      "-of", "csv=p=0:s=x", "-i", "pipe:0",
    ], { input: jpeg }).toString().trim();
    assert.equal(dimensions, `${width}x${height}`);
    const pixel = execFileSync("ffmpeg", [
      "-v", "error", "-i", "pipe:0", "-vf", "scale=1:1", "-frames:v", "1",
      "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ], { input: jpeg });
    assert.equal(pixel.length, 3);
    assert.ok(pixel[channel] > 220 && pixel[1] < 30 && pixel[2 - channel] < 30, `unexpected thumbnail RGB ${[...pixel]}`);
  };
  const photoBytes = readFileSync(largePhoto);
  for (const [index, base] of [tsBase, rustBase].entries()) {
    const large = largePhotos[index], small = smallPhotos[index];
    assert.ok(large && small);
    assert.deepEqual(await fetchPhoto(base, large.full, "image/png"), photoBytes);
    checkThumbnail(await fetchPhoto(base, small.thumb, "image/jpeg"), 160, 90, 0);
    const jpeg = await fetchPhoto(base, large.thumb, "image/jpeg");
    checkThumbnail(jpeg, 480, 270, 0);
    assert.deepEqual(await fetchPhoto(base, large.thumb, "image/jpeg"), jpeg);
    for (const prefix of ["/api/", "/api/v1/"]) {
      const full = large.full.replace("/api/", prefix);
      await imageHead(base, full, 200, "image/png", photoBytes.length);
      await imageHead(base, large.thumb.replace("/api/", prefix), 200, "image/jpeg", jpeg.length);
      await imageHead(base, full.replace(/\/\d+\/[^/]+\/full$/, "/0/expired/full"), 401);
    }
  }
  compared += 6;
  const heldPhoto = `${largePhoto}.fixture-held`;
  renameSync(largePhoto, heldPhoto);
  try {
    for (const [index, base] of [tsBase, rustBase].entries()) await imageHead(base, largePhotos[index]!.full, 404);
    mkdirSync(largePhoto);
    for (const [index, base] of [tsBase, rustBase].entries()) {
      const original = largePhotos[index]!.full.replace("/api/", "/api/v1/");
      await imageHead(base, original, 404);
      const get = await call(base, original, "GET", undefined, null);
      assert.equal(get.status, 404);
      await get.arrayBuffer();
    }
  } finally {
    if (existsSync(largePhoto)) rmdirSync(largePhoto);
    renameSync(heldPhoto, largePhoto);
  }
  compared += 3;
  writePhoto("blue", "600x900");
  utimesSync(largePhoto, 1_800_000_000, 1_800_000_000);
  for (const [index, base] of [tsBase, rustBase].entries()) {
    const photo = largePhotos[index]!;
    const thumbnails = await Promise.all(Array.from({ length: 3 }, () => fetchPhoto(base, photo.thumb, "image/jpeg")));
    checkThumbnail(thumbnails[0], 480, 720, 2);
    for (const jpeg of thumbnails) assert.ok(jpeg.equals(thumbnails[0]), 'concurrent thumbnail differs from the first response');
    assert.deepEqual(await fetchPhoto(base, photo.thumb, "image/jpeg"), thumbnails[0]);
    assert.deepEqual(await fetchPhoto(base, photo.full, "image/png"), readFileSync(largePhoto));
  }
  const unsupported = Buffer.from("invalid PNG fixture");
  writeFileSync(largePhoto, unsupported);
  utimesSync(largePhoto, 1_800_000_002, 1_800_000_002);
  for (const [index, base] of [tsBase, rustBase].entries()) {
    assert.deepEqual(await fetchPhoto(base, largePhotos[index]!.thumb, "image/png"), unsupported);
    await imageHead(base, largePhotos[index]!.thumb.replace("/api/", "/api/v1/"), 200, "image/png", unsupported.length);
  }
  writePhoto("blue", "600x900");
  compared += 11;
  const comicLinks = await signedPair("comic", async (base) => (await document(base, "/api/comics/1")).base + "1", 200, "page two");
  for (const [index, base] of [tsBase, rustBase].entries()) {
    for (const prefix of ["/api/", "/api/v1/"]) {
      const page = comicLinks[index].replace("/api/", prefix);
      await imageHead(base, page, 200, "image/jpeg", Buffer.byteLength("page two"));
      await imageHead(base, page.replace(/\/1$/, "/99"), 404);
      await imageHead(base, page.replace(/\/\d+\/[^/]+\/1$/, "/0/expired/1"), 401);
    }
  }
  compared += 6;
  const heldComic = `${comicArchive}.fixture-held`;
  renameSync(comicArchive, heldComic);
  try {
    for (const [index, base] of [tsBase, rustBase].entries()) await imageHead(base, comicLinks[index], 404);
    writeFileSync(comicArchive, "invalid comic archive fixture");
    for (const [index, base] of [tsBase, rustBase].entries()) {
      const page = comicLinks[index].replace("/api/", "/api/v1/");
      await imageHead(base, page, 422);
      const get = await call(base, page, "GET", undefined, null);
      assert.equal(get.status, 422);
      await get.arrayBuffer();
    }
  } finally {
    rmSync(comicArchive, { force: true });
    renameSync(heldComic, comicArchive);
  }
  compared += 3;
  console.log("Signed photo and comic HEAD matched rendition metadata, invalid signatures, missing files and corrupt archives");
  const romLinks = await signedPair("ROM", async (base) => (await document(base, "/api/v1/games/1")).rom, 200, rom);
  for (const [index, base] of [tsBase, rustBase].entries()) {
    for (const prefix of ["/api/", "/api/v1/"]) {
      const path = romLinks[index].replace("/api/", prefix);
      await imageHead(base, path, 200, "application/octet-stream", Buffer.byteLength(rom));
      const invalid = path.replace(/\.nes$/, ".unsupported");
      assert.notEqual(invalid, path);
      await imageHead(base, invalid, 401);
    }
    const fixture = openDb([baselineDb, rustDb][index]);
    let diskPath: string;
    try { diskPath = fixture.prepare("SELECT path FROM games WHERE id=1").get()!.path as string; }
    finally { fixture.close(); }
    const heldRom = `${diskPath}.fixture-held`;
    renameSync(diskPath, heldRom);
    try {
      await imageHead(base, romLinks[index], 404);
      mkdirSync(diskPath);
      const path = romLinks[index].replace("/api/", "/api/v1/");
      await imageHead(base, path, 404);
      const get = await call(base, path, "GET", undefined, null);
      assert.equal(get.status, 404);
      await get.arrayBuffer();
    } finally {
      if (existsSync(diskPath)) rmdirSync(diskPath);
      renameSync(heldRom, diskPath);
    }
  }
  compared += 7;
  const playable = await compare("/api/search?q=long");
  const longId = playable.items.find((item: { title: string }) => item.title === "Long Fixture").id;
  const assetLink = (name: string, method: string) => async (base: string) => {
    // Software transcodes take longer under ARM64 emulation.
    const deadline = performance.now() + 120_000;
    while (performance.now() < deadline) {
      const asset = await document(base, "/api/v1/media/" + longId + "/" + name, method);
      if (asset.status === "ready") return asset.url;
      assert.equal(asset.status, "pending", name + " build should remain pending until ready");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(name + " did not finish");
  };
  const [mediaDetails, rustDetails] = await Promise.all([tsBase, rustBase].map(async base => {
    const detail = await document(base, "/api/media/" + longId);
    const { addedAt, ...file } = detail.file;
    // Fresh scans run on different clocks. Compare the rest of the response exactly.
    assert.ok(Number.isSafeInteger(addedAt) && Math.abs(Date.now() - addedAt) < 120_000);
    return { ...detail, file };
  }));
  assert.deepEqual(rustDetails, mediaDetails);
  compared++;
  const french = mediaDetails.audio.find((track: { lang: string }) => track.lang === "fra");
  assert.ok(french);
  for (const [index, base] of [tsBase, rustBase].entries()) {
    const response = await call(base, "/api/v1/media/" + longId + "/playback", "POST", {
      audioIndex: french.index, start: 3, forceTranscode: true,
    });
    assert.equal(response.status, 200);
    const playback = await response.json();
    assert.equal(playback.mode, "hls");
    assert.equal(playback.audioIndex, french.index);
    assert.equal(playback.start, 3);
    try {
      const textTrack = await call(base, playback.subtitles[0].url, "GET", undefined, null);
      assert.equal(textTrack.status, 200);
      assert.match(textTrack.headers.get("content-type") ?? "", /^text\/vtt\b/);
      assert.match(await textTrack.text(), /^WEBVTT[\s\S]*Fixture subtitle/);
      const playlist = await (await call(base, playback.url, "GET", undefined, null)).text();
      const segment = playlist.split(/\r?\n/).find(line => /^seg\d+\.ts$/.test(line));
      assert.ok(segment);
      const data = await call(base, "/api/hls/" + playback.sid + "/" + segment, "GET", undefined, null);
      assert.equal(data.status, 200);
      const sample = join(root, "selected-audio-" + index + ".ts");
      writeFileSync(sample, Buffer.from(await data.arrayBuffer()));
      const tracks = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,start_time", "-of", "json", sample]);
      const starts = JSON.parse(tracks.toString()).streams;
      const videoTime = Number(starts.find((stream: { codec_type: string }) => stream.codec_type === "video").start_time);
      const audioTime = Number(starts.find((stream: { codec_type: string }) => stream.codec_type === "audio").start_time);
      assert.ok(Math.abs(videoTime - 3) < 0.5, "HLS seek stays on the media timeline");
      assert.ok(Math.abs(videoTime - audioTime) < 0.5, "selected audio stays in sync");
    } finally {
      assert.equal((await call(base, "/api/hls/" + playback.sid, "DELETE")).status, 200);
    }
  }
  // A Cast receiver uses the offered LAN URL without the TV sender's profile credential.
  for (const prefix of ["/api", "/api/v1"]) {
    for (const [index, base] of [tsBase, rustBase].entries()) {
      const response = await call(base, prefix + "/media/" + longId + "/playback", "POST", {
        cast: true, start: mediaDetails.duration - 1,
      });
      assert.equal(response.status, 200);
      const offer = await response.json();
      assert.equal(offer.mode, "hls");
      assert.equal(offer.start, mediaDetails.duration - 5);
      const playlist = new URL(offer.url);
      assert.equal(playlist.origin, lanBase);
      const receiver = (url: URL) => call(base, url.pathname + url.search, "GET", undefined, null);
      try {
        const manifest = await receiver(playlist);
        assert.equal(manifest.status, 200);
        assert.equal(manifest.headers.get("access-control-allow-origin"), "*");
        const segment = (await manifest.text()).split(/\r?\n/).find(line => /^seg\d+\.ts$/.test(line));
        assert.ok(segment);
        const media = await receiver(new URL(segment, playlist));
        assert.equal(media.status, 200);
        assert.equal(media.headers.get("access-control-allow-origin"), "*");
        const segmentFile = join(root, "cast-segment-" + index + ".ts");
        writeFileSync(segmentFile, Buffer.from(await media.arrayBuffer()));
        const codecs = JSON.parse(execFileSync("ffprobe", [
          "-v", "error", "-show_entries", "stream=codec_name", "-of", "json", segmentFile,
        ]).toString()).streams.map((stream: { codec_name: string }) => stream.codec_name).sort();
        assert.deepEqual(codecs, ["aac", "h264"]);
        const subtitle = new URL(offer.subtitles[0].url);
        assert.equal(subtitle.origin, lanBase);
        const caption = await receiver(subtitle);
        assert.equal(caption.status, 200);
        assert.match(await caption.text(), /^WEBVTT[\s\S]*Fixture subtitle/);
      } finally {
        assert.equal((await call(base, prefix + "/hls/" + offer.sid, "DELETE")).status, 200);
      }
      assert.equal((await receiver(playlist)).status, 404);
    }
    compared += 6;
  }

  // Replace the embedded text with an equal-length cue without changing the catalog row.
  const subtitleMovie = join(media, "Long.Fixture.2024.mp4");
  const originalMovie = readFileSync(subtitleMovie);
  const originalStat = statSync(subtitleMovie);
  const revisedMovie = Buffer.from(originalMovie);
  const cueOffset = originalMovie.indexOf("Fixture subtitle");
  assert.notEqual(cueOffset, -1);
  revisedMovie.write("Revised subtitle", cueOffset);
  const subtitleTrack = mediaDetails.subtitles.find((track: { text: boolean }) => track.text);
  const subtitleAsset = `/subtitles/${longId}/${subtitleTrack.index}.vtt`;
  const exposedSubtitle = async (base: string, prefix: string, method: "GET" | "HEAD", token: string | null = admin) => {
    const response = await call(base, prefix + subtitleAsset, method, undefined, token);
    const body = await response.text();
    if (!token) {
      assert.equal(response.status, 401);
      assert.equal(body, "");
      return body;
    }
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/vtt; charset=utf-8");
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    if (method === "HEAD") {
      assert.equal(body, "");
      return response.headers.get("content-length");
    }
    return body;
  };
  const bases = [tsBase, rustBase];
  const oldCues = await Promise.all(bases.map(base => exposedSubtitle(base, "/api", "GET")));
  assert.deepEqual(oldCues, [oldCues[0], oldCues[0]]);
  assert.match(oldCues[0] ?? "", /Fixture subtitle/);
  compared++;
  const cacheName = `${longId}-${subtitleTrack.index}.cache`;
  const [tsCache, rustCache] = ["ts-data", "rs-data"].map(dir => join(root, dir, "subs", cacheName));
  const cached = readFileSync(rustCache);
  assert.deepEqual(cached, readFileSync(tsCache), "the reference can reuse Rust's cache on rollback");
  const note = "\nNOTE Warm cache fixture\n\n";
  for (const file of [tsCache, rustCache]) writeFileSync(file, Buffer.concat([cached, Buffer.from(note)]));
  const warm = await Promise.all(bases.map(base => exposedSubtitle(base, "/api/v1", "GET")));
  assert.deepEqual(warm, [oldCues[0] + note, oldCues[0] + note], "both servers reuse the cached bytes");
  compared++;
  try {
    writeFileSync(subtitleMovie, revisedMovie);
    utimesSync(subtitleMovie, originalStat.atime, new Date(originalStat.mtimeMs + 2000));
    assert.equal(statSync(subtitleMovie).size, originalStat.size);
    const revisedCues = await Promise.all(bases.map(base => exposedSubtitle(base, "/api/v1", "GET")));
    assert.match(revisedCues[0] ?? "", /Revised subtitle/, "the TypeScript cache must follow the source revision");
    assert.deepEqual(revisedCues, [revisedCues[0], revisedCues[0]]);
    compared++;
    for (const prefix of ["/api", "/api/v1"]) {
      for (const base of bases) {
        assert.equal(await exposedSubtitle(base, prefix, "HEAD"), String(Buffer.byteLength(revisedCues[0]!)));
        await exposedSubtitle(base, prefix, "HEAD", null);
      }
      compared += 2;
    }
  } finally {
    writeFileSync(subtitleMovie, originalMovie);
    utimesSync(subtitleMovie, originalStat.atime, originalStat.mtime);
  }
  const restoredCues = await Promise.all(bases.map(base => exposedSubtitle(base, "/api", "GET")));
  assert.deepEqual(restoredCues, oldCues);
  compared++;
  for (const file of [tsCache, rustCache]) rmSync(file);
  const simultaneous = await Promise.all(bases.map(base => Promise.all([
    exposedSubtitle(base, "/api", "GET"), exposedSubtitle(base, "/api/v1", "GET"),
  ])));
  assert.deepEqual(simultaneous, [oldCues, oldCues]);
  assert.deepEqual(readFileSync(tsCache), readFileSync(rustCache));
  compared += 2;
  console.log("WebVTT cache matched across servers and replaced stale cues after a same-size source revision");

  // A synthetic PGS cue with a solid white 60x20 bitmap at x=40, y=56 on a 160x90 canvas.
  const pgs = join(root, "fixture.sup");
  writePgsCue(pgs, 5, 16);
  const pictureMovie = join(media, "Picture.Subtitle.Fixture.2024.mkv");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=24:d=20",
    "-f", "lavfi", "-i", "sine=frequency=480:duration=20", "-i", subtitles, "-f", "sup", "-i", pgs,
    "-map", "0:v:0", "-map", "1:a:0", "-map", "2:s:0", "-map", "3:s:0",
    "-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "language=jpn", "-metadata:s:s:1", "title=Picture fixture",
    "-c:v", "libx264", "-c:a", "aac", "-c:s:0", "ass", "-c:s:1", "copy", "-copyts", pictureMovie]);
  const pictureTimes = execFileSync("ffprobe", ["-v", "error", "-select_streams", "s:1",
    "-show_entries", "packet=pts_time", "-of", "csv=p=0", pictureMovie], { encoding: "utf8" });
  const [on, off, ...extra] = pictureTimes.trim().split(/\r?\n/).map(Number);
  assert.equal(extra.length, 0);
  assert.ok(Math.abs(on - 5) <= 0.05 && Math.abs(off - 16) <= 0.05,
    "the muxed PGS track keeps its authored cue times within the AAC priming delay");
  await compare("/api/scan", "POST");
  const pictureSearch = await compare("/api/search?q=Picture%20Subtitle%20Fixture");
  const pictureId = pictureSearch.items.find((item: { title: string }) => item.title === "Picture Subtitle Fixture").id;
  for (const base of [tsBase, rustBase]) {
    const route = "/api/v1/media/" + pictureId + "/playback";
    const caps = { containers: ["mkv"], video: ["h264"], audio: ["aac"] };
    const direct = await call(base, route, "POST", { caps, burnSub: 2 });
    assert.equal(direct.status, 200);
    const directInfo = await direct.json();
    assert.equal(directInfo.mode, "direct", "a text subtitle index cannot enable image burn-in");
    assert.deepEqual(directInfo.subtitles.map((track: { index: number; lang: string }) => [track.index, track.lang]), [[2, "eng"]]);
    assert.deepEqual(directInfo.bitmapSubtitles, [{ index: 3, label: "Japanese · Picture fixture", lang: "jpn" }]);
    const textTrack = await call(base, directInfo.subtitles[0].url, "GET", undefined, null);
    assert.equal(textTrack.status, 200);
    const cue = /^WEBVTT[\s\S]*00:03\.(\d{3}) --> 00:05\.(\d{3})[\s\S]*Fixture subtitle/.exec(await textTrack.text());
    assert.ok(cue);
    assert.equal(cue[1], cue[2]);
    assert.ok(Number(cue[1]) <= 50, "text subtitle shift stays within AAC priming delay");
    const wrongTrack = await call(base, directInfo.subtitles[0].url.replace("/2.vtt", "/3.vtt"), "GET", undefined, null);
    assert.equal(wrongTrack.status, 404);
    await wrongTrack.arrayBuffer();

    for (const [start, burnSub, firstWhite, laterWhite] of [
      [3, 999, false, false],
      [3, 3, false, true],
      [8, 3, true, true],
      [15, 3, true, false],
    ] as const) {
      const response = await call(base, route, "POST", { caps, start, forceTranscode: true, burnSub });
      assert.equal(response.status, 200);
      const playback = await response.json();
      assert.equal(playback.mode, "hls");
      assert.equal(playback.start, start);
      assert.equal(playback.plan.reasons.includes("burn-in subtitles"), burnSub === 3);
      try {
        // The Rust server cuts shorter segments, so join the ones that cover the first four seconds.
        const parts: Buffer[] = [];
        for (let covered = 0, tries = 0; covered < 3.5; tries++) {
          assert.ok(tries < 100, "the first segments did not appear");
          const playlist = await (await call(base, playback.url)).text();
          const listed = [...playlist.matchAll(/#EXTINF:([\d.]+),\r?\n(seg\d+\.ts)/g)].slice(parts.length);
          if (!listed.length) await new Promise(resolve => setTimeout(resolve, 100));
          for (const [, seconds, segment] of listed) {
            if (covered >= 3.5) break;
            const response = await call(base, "/api/hls/" + playback.sid + "/" + segment);
            assert.equal(response.status, 200);
            parts.push(Buffer.from(await response.arrayBuffer()));
            covered += Number(seconds);
          }
        }
        const bytes = Buffer.concat(parts);
        const { streams } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-f", "mpegts", "-i", "pipe:0",
          "-show_entries", "stream=codec_type,start_time", "-of", "json"], { input: bytes, encoding: "utf8" }));
        for (const codec of ["audio", "video"]) {
          const timing = streams.find((stream: { codec_type: string }) => stream.codec_type === codec);
          assert.ok(timing && Math.abs(Number(timing.start_time) - start) < 0.5, codec + " keeps its seek timestamp");
        }
        for (const [time, white] of [["0.5", firstWhite], ["3", laterWhite]] as const) {
          const pixel = subtitlePixel(bytes, time);
          assert.equal(pixel.length, 3);
          const expected = white ? [...pixel].every(channel => channel > 220) : pixel[2] > 220 && pixel[0] < 30;
          assert.ok(expected, `start ${start}, track ${burnSub}, frame ${time}: RGB ${[...pixel]}`);
        }
      } finally {
        assert.equal((await call(base, "/api/hls/" + playback.sid, "DELETE")).status, 200);
      }
    }
  }
  compared += 19;


  if (process.env.NERDFLIX_TEST_LONG_PGS === "1") {
    const longMovie = join(media, "Long.PGS.Fixture.2026.mkv");
    const seekAt = makeLongPgsFixture(root, longMovie);
    await compare("/api/scan", "POST");
    const match = (await compare("/api/search?q=Long%20PGS%20Fixture")).items.find((item: { title: string }) => item.title === "Long PGS Fixture");
    assert.ok(match);
    const ffmpegReadBytes = (parent: number | undefined) => {
      if (process.platform !== "linux" || parent === undefined) return null;
      try {
        const tasks = "/proc/" + parent + "/task";
        const children = new Set(readdirSync(tasks).flatMap(task => {
          try { return readFileSync(tasks + "/" + task + "/children", "utf8").trim().split(/\s+/); }
          catch { return []; }
        }));
        const ffmpegPid = [...children].find(pid => {
          if (!pid) return false;
          try {
            const args = readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0");
            return args.includes(longMovie) && args.some(arg => arg.endsWith("/index.m3u8"));
          }
          catch { return false; }
        });
        if (!ffmpegPid) return null;
        const count = /^rchar:\s+(\d+)$/m.exec(readFileSync("/proc/" + ffmpegPid + "/io", "utf8"));
        return count ? Number(count[1]) : null;
      } catch {
        return null;
      }
    };
    const measureSeek = async (base: string, parent: number | undefined, burn: boolean) => {
      const before = performance.now();
      const response = await call(base, "/api/v1/media/" + match.id + "/playback", "POST", {
        start: seekAt, forceTranscode: true, ...(burn ? { burnSub: 2 } : {}),
      });
      assert.equal(response.status, 200);
      const playback = await response.json();
      assert.equal(playback.mode, "hls");
      assert.equal(playback.start, seekAt);
      assert.equal(playback.plan.reasons.includes("burn-in subtitles"), burn);
      try {
        const playlist = await call(base, playback.url);
        assert.equal(playlist.status, 200);
        const segment = (await playlist.text()).split(/\r?\n/).find(name => /^seg\d+\.ts$/.test(name));
        assert.ok(segment);
        const media = await call(base, "/api/hls/" + playback.sid + "/" + segment);
        assert.equal(media.status, 200);
        const bytes = Buffer.from(await media.arrayBuffer());
        const elapsed = Math.round(performance.now() - before);
        const read = ffmpegReadBytes(parent);
        const first = subtitlePixel(bytes, "0.5");
        // The servers cut segments of different lengths, so read until the third second is there.
        let after: ReturnType<typeof subtitlePixel> = subtitlePixel(bytes, "3");
        for (let next = Number(segment.match(/\d+/)![0]) + 1, joined = bytes; after.length === 0 && joined.length < 64 << 20; next++) {
          const more = await call(base, "/api/hls/" + playback.sid + "/" + segment.replace(/\d+/, digits => String(next).padStart(digits.length, "0")));
          if (more.status !== 200) break;
          joined = Buffer.concat([joined, Buffer.from(await more.arrayBuffer())]);
          after = subtitlePixel(joined, "3");
        }
        assert.equal(first.length, 3);
        assert.equal(after.length, 3);
        assert.ok(burn ? [...first].every(channel => channel > 220) : first[2] > 220 && first[0] < 30);
        assert.ok(after[2] > 220 && after[0] < 30, "the late cue clears at its authored end");
        return { elapsed, read };
      } finally {
        assert.equal((await call(base, "/api/hls/" + playback.sid, "DELETE")).status, 200);
      }
    };
    for (const [label, base, parent] of [["TypeScript", tsBase, process.pid], ["Rust", rustBase, child.pid]] as const) {
      const plain: Awaited<ReturnType<typeof measureSeek>>[] = [];
      const burnIn: Awaited<ReturnType<typeof measureSeek>>[] = [];
      for (let run = 0; run < 3; run++) {
        plain.push(await measureSeek(base, parent, false));
        burnIn.push(await measureSeek(base, parent, true));
      }
      console.log(label + " long PGS seek in " + Math.round(statSync(longMovie).size / (1 << 20)) + " MiB: " +
        "plain " + plain.map(sample => sample.elapsed).join(", ") + " ms, burn-in " + burnIn.map(sample => sample.elapsed).join(", ") + " ms");
      if (process.platform === "linux") {
        const mib = (samples: typeof plain) => samples.map(({ read }) => read === null ? "unavailable" : (read / (1 << 20)).toFixed(1));
        console.log(label + " FFmpeg logical reads at first segment: plain " + mib(plain).join(", ") +
          " MiB, burn-in " + mib(burnIn).join(", ") + " MiB");
      }
    }
  }
  const offlineLinks = await signedPair("download", assetLink("download", "POST"));
  const previewPath = `/media/${longId}/trickplay`;
  for (const base of [tsBase, rustBase]) {
    const head = await call(base, "/api" + previewPath, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(Buffer.byteLength(JSON.stringify({ status: "pending" }))));
    assert.equal(await head.text(), "");
  }
  // Give an accidentally enqueued job time to produce this small generated sheet.
  await new Promise(resolve => setTimeout(resolve, 2000));
  for (const prefix of ["/api", "/api/v1"]) {
    assert.deepEqual(await compare(prefix + previewPath + "?peek=1"), { status: "none" }, "cold HEAD must not enqueue a sheet");
  }
  const spriteLinks = await signedPair("trickplay sheet", assetLink("trickplay", "GET"));
  for (const base of [tsBase, rustBase]) {
    const plan = await call(base, "/api/v1" + previewPath + "?peek=1");
    assert.equal(plan.status, 200);
    const planBody = await plan.text();
    assert.equal(JSON.parse(planBody).status, "ready");
    const head = await call(base, "/api/v1" + previewPath + "?peek=1", "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(Buffer.byteLength(planBody)));
    assert.equal(await head.text(), "");
  }
  compared += 3;
  const signedAssets = [
    { path: "/download/", dir: "downloads", ext: "mp4", type: "video/mp4", cache: null, links: offlineLinks, other: spriteLinks },
    { path: "/trickplay/", dir: "trickplay", ext: "jpg", type: "image/jpeg", cache: "private, max-age=86400", links: spriteLinks, other: offlineLinks },
  ];
  for (const asset of signedAssets) {
    for (const [index, base] of [tsBase, rustBase].entries()) {
      const query = new URL(asset.links[index], base).search;
      const otherScope = new URL(asset.other[index], base).search;
      const file = join(root, ["ts-data", "rs-data"][index], asset.dir, `${longId}.${asset.ext}`);
      const expected = readFileSync(file);
      const getOrHead = async (prefix: string, method: "GET" | "HEAD", status: number, search = query) => {
        const response = await call(base, prefix + asset.path + longId + search, method, undefined, null);
        assert.equal(response.status, status, `${method} ${prefix}${asset.path}${longId}`);
        const body = Buffer.from(await response.arrayBuffer());
        if (status === 200) {
          assert.equal(response.headers.get("content-type"), asset.type);
          assert.equal(response.headers.get("content-length"), String(expected.length));
          assert.equal(response.headers.get("cache-control"), asset.cache);
          assert.equal(response.headers.get("x-content-type-options"), "nosniff");
          if (method === "GET") assert.deepEqual(body, expected);
        }
        if (method === "HEAD" || status === 404) assert.equal(body.length, 0);
      };
      for (const prefix of ["/api", "/api/v1"]) {
        await getOrHead(prefix, "GET", 200);
        await getOrHead(prefix, "HEAD", 200);
        await getOrHead(prefix, "HEAD", 401, "?exp=0&sig=expired");
        await getOrHead(prefix, "HEAD", 401, otherScope);
      }
      const held = `${file}.fixture-held`;
      renameSync(file, held);
      try {
        await getOrHead("/api", "GET", 404);
        await getOrHead("/api/v1", "HEAD", 404);
        mkdirSync(file);
        await getOrHead("/api", "HEAD", 404);
        await getOrHead("/api/v1", "GET", 404);
      } finally {
        if (existsSync(file)) rmdirSync(file);
        renameSync(held, file);
      }
    }
    compared += 12;
  }
  console.log("Signed offline files and trickplay sheets matched GET and HEAD metadata, signature scope and unavailable files");
  for (const path of [baselineDb, rustDb]) {
    const fixture = openDb(path);
    try {
      fixture.exec("INSERT INTO podcasts (id,url,title) VALUES (9,'http://127.0.0.1:1/fixture-feed','Fixture podcast')");
      fixture.exec("INSERT INTO podcast_episodes (id,podcast_id,guid,title,url,pub,duration) VALUES (9,9,'episode','Fixture episode','http://127.0.0.1:1/episode.mp3',1,300)");
    } finally {
      fixture.close();
    }
  }
  await signedPair("podcast", async (base) => (await document(base, "/api/v1/podcasts/9")).episodes[0].src, 502);
  const legacyPodcastAudio = (await document(tsBase, "/api/podcasts/9")).episodes[0].src;
  const signedPodcastAudio = new Map<string, string>();
  // The podcast uses a blocked loopback enclosure. A 502 verifies the new signed URL
  // reached provider policy without contacting a real provider.
  for (const base of [tsBase, rustBase]) {
    const result = await call(base, "/api/podcasts/episodes/9/progress", "PUT", { pos: 55, duration: 300 });
    assert.equal(result.status, 200);
    for (const prefix of ["/api", "/api/v1"]) {
      const refresh = await call(base, prefix + "/podcasts/9/refresh", "POST");
      assert.equal(refresh.status, 502);
      assert.deepEqual(await refresh.json(), { error: "address not allowed" });
    }
    const podcast = await document(base, "/api/v1/podcasts/9");
    assert.equal(podcast.title, "Fixture podcast");
    const { src, ...episode } = podcast.episodes[0];
    assert.ok(src.startsWith("/api/podcasts/episodes/9/audio?"));
    signedPodcastAudio.set(base, src);
    assert.deepEqual(podcast.episodes.length, 1);
    assert.deepEqual(episode, {
      id: 9, title: "Fixture episode", pub: 1, duration: 300, desc: "", pos: 55, pdur: 300,
    });
    const extras = (await document(base, "/api/home")).continueExtras;
    assert.ok(extras.some((extra: { id: number; type: string }) => extra.id === 9 && extra.type === "podcast"));
  }
  compared += 3;
  for (const prefix of ["/api", "/api/v1"]) {
    const enclosure = prefix + "/podcasts/episodes/9/audio";
    for (const [path, token, status, error] of [
      [enclosure, null, 401, "unauthorized"],
      [prefix + "/podcasts/episodes/9999/audio", admin, 404, null],
      [enclosure, admin, 502, "address not allowed"],
      [enclosure + "?exp=0&sig=expired", null, 401, "unauthorized"],
    ] as const) {
      const [reference, candidate] = await Promise.all([tsBase, rustBase].map(async base => {
        const head = await call(base, path, "HEAD", undefined, token);
        const get = await call(base, path, "GET", undefined, token);
        assert.equal(head.status, status, "HEAD " + path);
        assert.equal(get.status, status, "GET " + path);
        assert.equal(await head.text(), "");
        const body = await get.text();
        assert.deepEqual(body ? JSON.parse(body) : null, error ? { error } : null);
        if (error) {
          assert.equal(head.headers.get("content-length"), String(Buffer.byteLength(body)));
          assert.equal(head.headers.get("content-type"), get.headers.get("content-type"));
        }
        return head;
      }));
      assert.equal(candidate.headers.get("content-type")?.split(";")[0], reference.headers.get("content-type")?.split(";")[0]);
      compared += 2;
    }
    for (const base of [tsBase, rustBase]) {
      const signed = signedPodcastAudio.get(base)!;
      const response = await call(base, enclosure + new URL(signed, base).search, "HEAD", undefined, null);
      assert.equal(response.status, 502);
      assert.equal(await response.text(), "");
    }
    const carried = await call(rustBase, enclosure + new URL(legacyPodcastAudio, tsBase).search, "HEAD", undefined, null);
    assert.equal(carried.status, 401);
    assert.equal(await carried.text(), "");
    compared++;
  }
  console.log("Podcast HEAD matched authorization, signed links, missing episodes and provider denial across both API prefixes");
  await compare("/api/media/2/edits", "PUT", { title: "Edited", year: 2020 });
  await compare("/api/media/2/edits");
  await compare("/api/media/2/match", "PUT", { tmdbId: null });
  await compare("/api/metadata/refresh", "POST");
  await compare("/api/continue/podcast/9", "DELETE");
  const { id: ownerId } = await compare("/api/profiles", "POST", { name: "Private library owner" });
  const otherSave = Buffer.from("a different profile save").toString("base64");
  const originalSave = Buffer.from("test").toString("base64");
  await Promise.all([tsBase, rustBase].map(async base => {
    const path = "/api/v1/games/1/state";
    const state = async (method: string, profile: number, status: number, body?: object, expected?: object) => {
      const response = await call(base, path, method, body, admin, profile);
      assert.equal(response.status, status);
      if (expected) assert.deepEqual(await response.json(), expected);
      else await response.arrayBuffer();
    };
    await state("GET", ownerId, 404);
    const untouched = await call(base, "/api/v1/games/1", "GET", undefined, admin, ownerId);
    assert.equal(untouched.status, 200);
    assert.equal((await untouched.json()).hasState, false);
    await state("PUT", ownerId, 200, { data: otherSave }, { ok: true });
    await state("GET", ownerId, 200, undefined, { data: otherSave });
    await state("PUT", ownerId, 400, { data: "!" }, { error: "state is empty or too large" });
    await state("GET", ownerId, 200, undefined, { data: otherSave });
    await state("GET", 1, 200, undefined, { data: originalSave });
    await state("PUT", 2, 403, { data: otherSave });
    await state("GET", 2, 403);
  }));
  compared += 9;
  {
    const maxBytes = 32 << 20;
    const bytes = Buffer.alloc(maxBytes, 0xa5);
    bytes.write("game save size fixture");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const largest = { data: bytes.toString("base64") };
    const tooLarge = { data: Buffer.alloc(maxBytes + 1, 0x59).toString("base64") };
    const tooLargeForHttp = JSON.stringify({ data: "A".repeat(48 << 20) });
    for (const base of [tsBase, rustBase]) {
      const saved = await call(base, "/api/games/1/state", "PUT", largest, admin, ownerId);
      assert.equal(saved.status, 200);
      assert.deepEqual(await saved.json(), { ok: true });
      const beyond = await call(base, "/api/v1/games/1/state", "PUT", tooLarge, admin, ownerId);
      assert.equal(beyond.status, 400);
      assert.deepEqual(await beyond.json(), { error: "state is empty or too large" });
      // Observe a rejection sent before reading the body as well as one sent after streaming it.
      const rejected = await new Promise<number | undefined>((resolve, reject) => {
        const outgoing = httpRequest(base + "/api/games/1/state", {
          method: "PUT",
          headers: { authorization: `Bearer ${admin}`, "x-profile": String(ownerId), "content-type": "application/json",
            "content-length": tooLargeForHttp.length, expect: "100-continue" },
        }, response => {
          response.resume();
          resolve(response.statusCode);
        });
        outgoing.setTimeout(25_000, () => outgoing.destroy(new Error("game save limit response timed out")));
        outgoing.once("error", reject);
        outgoing.once("continue", () => outgoing.end(tooLargeForHttp));
        outgoing.flushHeaders();
      });
      assert.equal(rejected, 413);
      const response = await call(base, "/api/v1/games/1/state", "GET", undefined, admin, ownerId);
      assert.equal(response.status, 200);
      const result = Buffer.from((await response.json()).data, "base64");
      assert.equal(result.length, maxBytes);
      assert.equal(createHash("sha256").update(result).digest("hex"), digest);
      const original = await call(base, "/api/games/1/state");
      assert.equal(original.status, 200);
      assert.deepEqual(await original.json(), { data: originalSave });
      const restored = await call(base, "/api/v1/games/1/state", "PUT", { data: otherSave }, admin, ownerId);
      assert.equal(restored.status, 200);
      await restored.arrayBuffer();
    }
    compared += 6;
  }
  const privateGames = join(media, "Private Games");
  mkdirSync(privateGames);
  writeFileSync(join(privateGames, "Private Game.nes"), rom);
  const gameLibrary = await compare("/api/libraries", "POST", { name: "Private Games", path: privateGames, categoryId: gamesCategory.id });
  await compare("/api/scan", "POST");
  const gameIds = await Promise.all([tsBase, rustBase].map(async base => {
    const games = await document(base, "/api/games");
    return games.find((game: { title: string }) => game.title === "Private Game")?.id;
  }));
  assert.ok(gameIds[0]);
  assert.equal(gameIds[1], gameIds[0]);
  const gameState = "/api/games/" + gameIds[0] + "/state";
  await compare(gameState, "PUT", { data: originalSave });
  await compare(`/api/libraries/${gameLibrary.id}`, "PATCH", { ownerProfile: ownerId });
  const privateResponses = [];
  for (const method of ["GET", "PUT"]) {
    for (const [backend, base] of [["TypeScript", tsBase], ["Rust", rustBase]]) {
      const response = await call(base, gameState, method, method === "PUT" ? { data: otherSave } : undefined);
      privateResponses.push({ backend, method, status: response.status });
      await response.arrayBuffer();
    }
    compared++;
  }
  assert.deepEqual(privateResponses, [
    { backend: "TypeScript", method: "GET", status: 404 },
    { backend: "Rust", method: "GET", status: 404 },
    { backend: "TypeScript", method: "PUT", status: 404 },
    { backend: "Rust", method: "PUT", status: 404 },
  ], "game saves use the library owner's visibility");
  await compare(gameState, "PUT", { data: otherSave }, admin, ownerId);
  await compare(`/api/libraries/${gameLibrary.id}`, "PATCH", { ownerProfile: null });
  assert.deepEqual(await compare(gameState), { data: originalSave });
  assert.deepEqual(await compare(gameState, "GET", undefined, admin, ownerId), { data: otherSave });
  const privateRoot = join(media, "Private fixture");
  mkdirSync(privateRoot);
  const privateBookTitle = "Private library reader fixture";
  writeFileSync(join(privateRoot, "fixture.epub"), makeZip({
    ...SAMPLE_EPUB,
    "OEBPS/content.opf": SAMPLE_EPUB["OEBPS/content.opf"].replace("Tom &amp; Jerry", privateBookTitle),
  }));
  const chaptersFile = join(root, "private-chapters.ffmeta");
  writeFileSync(chaptersFile, [";FFMETADATA1", "[CHAPTER]", "TIMEBASE=1/1000", "START=0", "END=1000", "title=First chapter", ""].join("\n"));
  execFileSync("ffmpeg", ["-v", "error", "-i", movie, "-i", chaptersFile, "-map", "0", "-map_chapters", "1", "-c", "copy",
    join(privateRoot, "Private.Clip.2025.mp4")]);
  const { id: privateId } = await compare("/api/libraries", "POST", { name: "Private fixture", path: privateRoot, categoryId: 1 });
  await compare("/api/scan", "POST");
  const publicMovie = (await compareHome()).movies.find((item: { title: string }) => item.title === "Private Clip");
  assert.ok(publicMovie);
  const moviePath = "/media/" + publicMovie.id;
  const marker = { kind: "intro", start: 0.1, end: 0.9 };
  const chapter = { title: "First chapter", start: 0, end: 1 };
  assert.deepEqual(await compare("/api" + moviePath + "/markers", "PUT", [marker]), { ok: true });
  assert.deepEqual(await compare("/api/v1" + moviePath + "/markers"), [marker]);
  assert.deepEqual(await compare("/api" + moviePath + "/chapters"), [chapter]);
  const credits = { kind: "credits", start: 1, end: 1.9 };
  const replacement = { kind: "intro", start: 0.2, end: 0.8 };
  for (const prefix of ["/api", "/api/v1"]) {
    const path = prefix + moviePath + "/markers";
    for (const body of [[credits, null], [credits, { ...marker, end: marker.start }]]) {
      for (const base of bases) {
        const response = await call(base, path, "PUT", body);
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), { error: "expected [{kind: intro|credits, start, end}] with end > start" });
      }
      compared++;
      assert.deepEqual(await compare(path), [marker]);
    }
    await compare(path, "PUT", [credits, marker, replacement]);
    assert.deepEqual(await compare(path), [replacement, credits], "the last marker for each kind wins");
    await compare(path, "PUT", []);
    assert.deepEqual(await compare(path), []);
    await compare(path, "PUT", [marker]);
  }
  for (const [index, base] of bases.entries()) {
    const connection = index === 0 ? db! : openDb(rustDb);
    connection.exec(`CREATE TRIGGER fixture_marker_failure BEFORE INSERT ON markers
      WHEN NEW.kind = 'credits' BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END`);
    try {
      const response = await call(base, "/api/v1" + moviePath + "/markers", "PUT", [replacement, credits]);
      assert.equal(response.status, 500);
      await response.arrayBuffer();
    } finally {
      connection.exec("DROP TRIGGER fixture_marker_failure");
      if (index !== 0) connection.close();
    }
  }
  compared++;
  assert.deepEqual(await compare("/api" + moviePath + "/markers"), [marker], "a failed replacement rolls back the delete and partial insert");
  assert.deepEqual(await compare("/api/v1" + moviePath + "/markers", "PUT", [marker]), { ok: true }, "a write succeeds after the rollback");
  const watchPath = "/watchlist/" + publicMovie.id;
  const assertOnWatchlist = async (prefix: string, expected: boolean, profile?: number) => {
    const items = await compare(prefix + "/watchlist", "GET", undefined, admin, profile);
    assert.equal(items.some((item: { id: number }) => item.id === publicMovie.id), expected);
  };
  assert.deepEqual(await compare("/api" + watchPath, "PUT"), { ok: true });
  await assertOnWatchlist("/api/v1", true);
  const initialProgress = { pos: 12, duration: 80 };
  assert.deepEqual(await compare("/api" + moviePath + "/progress", "PUT", initialProgress), { ok: true });
  await compare("/api/libraries/" + privateId, "PATCH", { ownerProfile: ownerId });
  const sharedHome = await compareHome();
  const ownerHome = await compareHome(ownerId);
  assert.ok(!sharedHome.movies.some((item: { title: string }) => item.title === "Private Clip"));
  const privateMovie = ownerHome.movies.find((item: { title: string }) => item.title === "Private Clip");
  assert.ok(privateMovie);
  await assertOnWatchlist("/api", false);
  assert.deepEqual(await compare("/api" + moviePath + "/markers", "GET", undefined, admin, ownerId), [marker]);
  assert.deepEqual(await compare("/api/v1" + moviePath + "/chapters", "GET", undefined, admin, ownerId), [chapter]);
  for (const base of [tsBase, rustBase]) {
    for (const prefix of ["/api", "/api/v1"]) {
      const path = prefix + "/media/" + privateMovie.id;
      assert.equal((await call(base, path)).status, 404);
      assert.equal((await call(base, path, "GET", undefined, admin, ownerId)).status, 200);
      for (const metadataPath of [moviePath + "/markers", moviePath + "/chapters"]) {
        for (const method of ["GET", "HEAD"]) {
          assert.equal((await call(base, prefix + metadataPath, method)).status, 404, method + " " + prefix + metadataPath);
        }
      }
      assert.equal((await call(base, path + "/progress", "PUT", { pos: 72, duration: 80 })).status, 404);
      for (const method of ["PUT", "DELETE"]) {
        assert.equal((await call(base, prefix + watchPath, method)).status, 404, method + " " + prefix + watchPath);
      }
      for (const watched of [true, false]) {
        assert.equal((await call(base, path + "/watched", "POST", { watched })).status, 404);
      }
    }
  }
  const assertMovieProgress = async (prefix: string, expected: unknown, profile?: number) => {
    for (const base of [tsBase, rustBase]) {
      const response = await call(base, prefix + moviePath, "GET", undefined, admin, profile);
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).progress, expected);
    }
  };
  await compare("/api/v1" + moviePath + "/watched", "POST", { watched: true }, admin, ownerId);
  await assertMovieProgress("/api", { pos: 2, duration: 2, watched: true, resumable: false }, ownerId);
  await compare("/api" + moviePath + "/watched", "POST", { watched: false }, admin, ownerId);
  await assertMovieProgress("/api/v1", undefined, ownerId);
  assert.deepEqual(await compare("/api/v1" + moviePath + "/progress", "PUT", { pos: 24, duration: 80 }, admin, ownerId), { ok: true });
  assert.deepEqual(await compare("/api" + watchPath, "PUT", undefined, admin, ownerId), { ok: true });
  await assertOnWatchlist("/api/v1", true, ownerId);
  assert.deepEqual(await compare("/api/v1" + watchPath, "DELETE", undefined, admin, ownerId), { ok: true });
  await assertOnWatchlist("/api", false, ownerId);
  await compare("/api/libraries/" + privateId, "PATCH", { ownerProfile: null });
  assert.deepEqual(await compare("/api" + moviePath + "/markers"), [marker]);
  assert.deepEqual(await compare("/api/v1" + moviePath + "/chapters"), [chapter]);
  await assertOnWatchlist("/api/v1", true);
  await assertOnWatchlist("/api", false, ownerId);
  await assertMovieProgress("/api/v1", { ...initialProgress, watched: false, resumable: true });
  await assertMovieProgress("/api", { pos: 24, duration: 80, watched: false, resumable: true }, ownerId);
  const selectedBook = await Promise.all([tsBase, rustBase].map(async base => {
    const books = await document(base, "/api/books");
    const book = books.find((item: { title: string }) => item.title === privateBookTitle);
    assert.ok(book, "generated book appears in the public library");
    return book.id;
  }));
  const [bookId] = selectedBook;
  assert.equal(selectedBook[1], bookId);
  const bookPath = "/books/" + bookId;
  const bookmarkPath = "/continue/book/" + bookId;
  const originalBookmark = { loc: "0:0.25", pct: 0.25 };
  const newBookmark = { loc: "1:0.5", pct: 0.75 };
  assert.deepEqual(await compare("/api" + bookPath + "/progress", "PUT", originalBookmark), { ok: true });
  assert.deepEqual(await compare("/api/v1" + bookPath + "/progress", "PUT", originalBookmark, admin, ownerId), { ok: true });
  const bookmarkChecks = async (prefix: string, bookmark: typeof originalBookmark | null, profile?: number) => {
    const observed = await Promise.all([tsBase, rustBase].map(async base => {
      const [listing, home, detail] = await Promise.all([
        call(base, prefix + "/books", "GET", undefined, admin, profile),
        call(base, prefix + "/home", "GET", undefined, admin, profile),
        call(base, prefix + bookPath, "GET", undefined, admin, profile),
      ]);
      assert.equal(listing.status, 200);
      assert.equal(home.status, 200);
      const listed = (await listing.json()).some((item: { id: number }) => item.id === bookId);
      const card = (await home.json()).continueExtras.find((item: { type: string; id: number }) =>
        item.type === "book" && item.id === bookId);
      const info = detail.ok ? await detail.json() : undefined;
      return {
        listed, status: detail.status,
        card: card && { title: card.title, pct: card.pct },
        saved: info && { loc: info.loc, pct: info.pct },
      };
    }));
    const expected = bookmark
      ? { listed: true, status: 200, card: { title: privateBookTitle, pct: bookmark.pct }, saved: bookmark }
      : { listed: false, status: 404, card: undefined, saved: undefined };
    assert.deepEqual(observed, [expected, expected], prefix + " book visibility and saved bookmark");
    compared += 3;
  };
  await bookmarkChecks("/api", originalBookmark);
  await compare("/api/libraries/" + privateId, "PATCH", { ownerProfile: ownerId });
  for (const prefix of ["/api", "/api/v1"]) {
    await bookmarkChecks(prefix, null);
    await bookmarkChecks(prefix, originalBookmark, ownerId);
    const denied = await Promise.all([tsBase, rustBase].map(async base => {
      const update = await call(base, prefix + bookPath + "/progress", "PUT", newBookmark);
      const dismiss = await call(base, prefix + bookmarkPath, "DELETE");
      await Promise.all([update.arrayBuffer(), dismiss.arrayBuffer()]);
      return [update.status, dismiss.status];
    }));
    assert.deepEqual(denied, [[404, 404], [404, 404]], prefix + " private book mutations");
    compared += 2;
  }
  assert.deepEqual(await compare("/api/v1" + bookmarkPath, "DELETE", undefined, admin, ownerId), { ok: true });
  assert.deepEqual(await compare("/api" + bookPath + "/progress", "PUT", newBookmark, admin, ownerId), { ok: true });
  await compare("/api/libraries/" + privateId, "PATCH", { ownerProfile: null });
  await bookmarkChecks("/api", originalBookmark);
  await bookmarkChecks("/api/v1", newBookmark, ownerId);
  assert.deepEqual(await compare("/api" + bookmarkPath, "DELETE"), { ok: true });
  assert.deepEqual(await compare("/api/v1" + bookmarkPath, "DELETE", undefined, admin, ownerId), { ok: true });
  await compare("/api/libraries/" + privateId, "PATCH", { ownerProfile: ownerId });
  const showMedia = [join(media, "Fixture.Serial.S01E01.mp4"), join(privateRoot, "Fixture.Serial.S01E02.mp4"),
    join(media, "Fixture.Serial.S01E03.mp4")];
  for (const path of showMedia) cpSync(movie, path);
  await compare("/api/scan", "POST");
  const serial = showMedia.map(path => db!.prepare("SELECT id, show_key AS key FROM media WHERE path = ?").get(path) as { id: number; key: string });
  assert.equal(new Set(serial.map(item => item.key)).size, 1);
  const nextPaths = serial.map(item => "/media/" + item.id + "/next");
  assert.equal((await compare("/api/v1" + nextPaths[0], "GET", undefined, admin, ownerId)).id, serial[1].id);
  assert.equal((await compare("/api" + nextPaths[1], "GET", undefined, admin, ownerId)).id, serial[2].id);
  for (const base of [tsBase, rustBase]) {
    for (const prefix of ["/api", "/api/v1"]) {
      for (const path of nextPaths) {
        for (const method of ["GET", "HEAD"]) {
          assert.equal((await call(base, prefix + path, method)).status, 404, method + " " + prefix + path);
        }
      }
    }
  }
  await compare("/api/libraries/" + privateId, "PATCH", { ownerProfile: null });
  assert.equal((await compare("/api/v1" + nextPaths[0])).id, serial[1].id);
  assert.equal((await compare("/api" + nextPaths[1])).id, serial[2].id);
  await compare("/api/libraries/" + privateId, "PATCH", { ownerProfile: ownerId });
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
  let liveMedia = { bytes: ts, type: "video/mp2t" };
  let source = "";
  let lineupStatus = 200, guideStatus = 200;
  let guideTitle = "Fixture guide";
  const guideAt = Math.floor(Date.now() / 1000) * 1000;
  const stamp = (time: number) => new Date(time).toISOString().replace(/[^0-9]/g, "").slice(0, 14) + " +0000";
  provider = createServer((req, res) => {
    if (req.url === "/stream.ts") {
      res.writeHead(200, { "content-type": liveMedia.type, "content-length": liveMedia.bytes.length }).end(liveMedia.bytes);
    } else if (req.url === "/lineup.m3u") {
      res.writeHead(lineupStatus, { "content-type": "audio/x-mpegurl" }).end(lineupStatus === 200
        ? "#EXTM3U\n#EXTINF:-1 tvg-id=\"fixture\" group-title=\"Local\",Fixture\n" + source + "/stream.ts\n" : "");
    } else if (req.url === "/guide.xml.gz") {
      const xml = '<tv><programme channel="fixture" start="' + stamp(guideAt - 60_000) + '" stop="' +
        stamp(guideAt + 60_000) + '"><title>' + guideTitle + '</title><desc>Fixture description</desc></programme></tv>';
      res.writeHead(guideStatus, { "content-type": "application/gzip" }).end(guideStatus === 200 ? gzipSync(xml) : undefined);
    } else {
      res.writeHead(404).end();
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  source = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
  await compare("/api/live/sources", "POST", {
    type: "m3u", name: "Fixture tuner", url: source + "/lineup.m3u", epgUrl: source + "/guide.xml.gz",
  });
  assert.deepEqual(await compare("/api/live/sources/1/refresh", "POST"), { channels: 1, guide: 1 });
  const channels = await compare("/api/live/channels");
  const guidePath = "/api/v1/live/guide?at=" + guideAt + "&hours=1";
  const originalGuide = await compare(guidePath);
  assert.deepEqual(originalGuide.channels[0].slots, [
    { start: guideAt - 60_000, stop: guideAt + 60_000, title: guideTitle, desc: "Fixture description" },
  ]);

  lineupStatus = 503;
  for (const base of [tsBase, rustBase]) {
    const response = await call(base, "/api/v1/live/sources/1/refresh", "POST");
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /503/);
  }
  compared++;
  assert.deepEqual(await compare("/api/v1/live/channels"), channels);
  assert.deepEqual(await compare(guidePath), originalGuide);

  lineupStatus = 200;
  guideStatus = 503;
  for (const base of [tsBase, rustBase]) {
    const response = await call(base, "/api/live/sources/1/refresh", "POST");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.channels, 1);
    assert.equal(body.guide, undefined);
    assert.match(body.guideError, /503/);
  }
  compared++;
  assert.deepEqual(await compare(guidePath), originalGuide);

  guideStatus = 200;
  guideTitle = "Recovered fixture guide";
  assert.deepEqual(await compare("/api/v1/live/sources/1/refresh", "POST"), { channels: 1, guide: 1 });
  const recoveredGuide = await compare(guidePath);
  assert.deepEqual(recoveredGuide.channels[0].slots, [
    { start: guideAt - 60_000, stop: guideAt + 60_000, title: guideTitle, desc: "Fixture description" },
  ]);
  await compare("/api/live/channels/1/nowplaying");
  for (const base of [tsBase, rustBase]) {
    const sessions: Array<{ sid: string; url: string }> = [];
    const playlist = (session: { url: string }) => call(base, session.url, "GET", undefined, null);
    try {
      for (let index = 0; index < 3; index++) {
        const demand = await call(base, "/api/media/1/playback", "POST", { forceTranscode: true });
        assert.equal(demand.status, 200);
        const session = await demand.json();
        assert.equal(session.mode, "hls");
        sessions.push(session);
      }
      const refreshed = await playlist(sessions[0]);
      assert.equal(refreshed.status, 200);
      assert.match(await refreshed.text(), /#EXTINF/);
      const head = await call(base, sessions[1].url, "HEAD", undefined, null);
      assert.equal(head.status, 200);
      assert.equal((await head.arrayBuffer()).byteLength, 0);

      const response = await call(base, "/api/live/channels/1/playback", "POST", {});
      const live = await response.json();
      assert.equal(response.status, 200, `${base === tsBase ? "TypeScript" : "Rust"} live startup: ${JSON.stringify(live)}`);
      assert.equal(live.live, true);
      sessions.push(live);
      const evicted = await playlist(sessions[1]);
      assert.equal(evicted.status, 404, "HEAD kept the older session eligible for eviction");
      await evicted.arrayBuffer();
      for (const session of [sessions[0], ...sessions.slice(2)]) {
        const available = await playlist(session);
        assert.equal(available.status, 200);
        assert.match(await available.text(), /seg\d{5}\.ts/);
      }
    } finally {
      for (const { sid } of sessions) {
        const end = await call(base, "/api/hls/" + sid, "DELETE");
        assert.equal(end.status, 200);
        await end.arrayBuffer();
      }
    }
  }
  compared += 14;
  const dvdLive = join(root, "live-dvd.mkv");
  execFileSync("ffmpeg", ["-v", "error", "-canvas_size", "160x90", "-i", pictureMovie, "-map", "0:v:0", "-map", "0:a:0", "-map", "0:s:1",
    "-c", "copy", "-c:s", "dvdsub", dvdLive]);
  liveMedia = { bytes: readFileSync(dvdLive), type: "video/x-matroska" };
  try {
    const dvdPixel = (bytes: Buffer, at: string) => execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ss", at,
      "-vf", "scale=160:90,crop=2:2:60:60,scale=1:1", "-frames:v", "1", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { input: bytes });
    for (const prefix of ["/api", "/api/v1"]) {
      for (const base of bases) {
        const sessions: string[] = [];
        try {
          for (const enabled of [false, true]) {
            const response = await call(base, prefix + "/live/channels/1/playback", "POST", enabled ? { replace: sessions[0], sub: 2 } : {});
            assert.equal(response.status, 200, await response.clone().text());
            const playback = await response.json();
            sessions.push(playback.sid);
            assert.deepEqual(playback.subTracks, [{ index: 2, lang: "jpn", codec: "dvd_subtitle" }]);
            assert.equal(playback.subSel, enabled ? 2 : null);
            // Six seconds into the fixture: segments last four seconds in TypeScript and two in Rust.
            const [position, at] = base === tsBase ? [1, "2"] as const : [3, "0.5"] as const;
            let segment: string | undefined;
            for (let attempt = 0; !segment && attempt < 60; attempt++) {
              const playlist = await call(base, playback.url, "GET", undefined, null);
              assert.equal(playlist.status, 200);
              segment = (await playlist.text()).split(/\r?\n/).filter(line => /^seg\d+\.ts$/.test(line))[position];
              if (!segment) await new Promise(resolve => setTimeout(resolve, 100));
            }
            assert.ok(segment, "the segment with the fixture cue did not appear");
            const segmentResponse = await call(base, prefix + "/hls/" + playback.sid + "/" + segment, "GET", undefined, null);
            assert.equal(segmentResponse.status, 200);
            const pixel = dvdPixel(Buffer.from(await segmentResponse.arrayBuffer()), at);
            assert.equal(pixel.length, 3);
            const expected = enabled ? [...pixel].every(channel => channel > 220) : pixel[2] > 220 && pixel[0] < 30;
            assert.ok(expected, `live DVD subtitles ${enabled ? "on" : "off"}: RGB ${[...pixel]}`);
          }
        } finally {
          for (const sid of sessions) assert.equal((await call(base, prefix + "/hls/" + sid, "DELETE")).status, 200);
        }
      }
      compared += 6;
    }
    if (process.env.NERDFLIX_TEST_LIVE_DVD_BROWSER === "1") {
      const { liveDvdSubtitleCheck } = await import("./rust-web.mjs");
      await liveDvdSubtitleCheck(bases, admin, "Fixture");
    }
  } finally {
    liveMedia = { bytes: ts, type: "video/mp2t" };
  }
  console.log("Live DVD bitmap subtitle tracks were listed and rendered on selection across both API prefixes");
  const upcoming = Date.now() + 60_000;
  await compare("/api/recordings", "POST", { channelId: 1, title: "Later", start: upcoming, stop: upcoming + 30_000 });
  await compare("/api/recordings", "POST", { channelId: 1, title: "Later", start: upcoming, stop: upcoming + 30_000 });
  await compare("/api/recordings/1", "DELETE");
  await compare("/api/recordings");
  const seriesTitle = "Fixture series";
  const advertised = upcoming + 3 * 60 * 60_000;
  const repeated = await compare("/api/v1/recordings", "POST", {
    channelId: 1, title: seriesTitle, start: advertised, stop: advertised + 60_000,
    series: true, keep: 2, padBefore: 30, padAfter: 45, deleteWatched: true,
  });
  assert.equal(repeated.start, advertised - 30_000);
  assert.equal(repeated.stop, advertised + 105_000);
  assert.ok(repeated.ruleId > 0);
  const rule = {
    id: repeated.ruleId, channelId: 1, channel: repeated.channel, title: seriesTitle,
    keep: 2, padBefore: 30, padAfter: 45, deleteWatched: true,
  };
  assert.deepEqual(await compare("/api/recordings", "POST", {
    channelId: 1, title: seriesTitle, start: advertised, stop: advertised + 60_000,
    series: true, keep: 99, padBefore: 30, padAfter: 45, deleteWatched: false,
  }), { error: "already scheduled" });
  assert.deepEqual(await compare("/api/recordings", "POST", {
    channelId: 9000, title: "Unknown channel", start: advertised, stop: advertised + 60_000,
    series: true,
  }), { error: "unknown channel" });
  const afterRejected = await compare("/api/recordings");
  assert.deepEqual(afterRejected.rules, [rule], "failed requests leave series rules unchanged");
  const next = advertised + 60 * 60_000;
  const seedProgramme = (database: ReturnType<typeof openDb>) => {
    const programme = database.prepare(`INSERT INTO live_epg (source_id, epg_id, start, stop, title)
      SELECT source_id, epg_id, ?, ?, ? FROM live_channels WHERE id = 1`);
    assert.equal(programme.run(next, next + 60_000, "fIXTURE sERIES").changes, 1);
    assert.equal(programme.run(next + 2 * 60_000, next + 180_000, "Different show").changes, 1);
    const outside = next + 8 * 86_400_000;
    assert.equal(programme.run(outside, outside + 60_000, seriesTitle).changes, 1);
  };
  seedProgramme(db);
  const rustGuide = openDb(rustDb);
  try { seedProgramme(rustGuide); }
  finally { rustGuide.close(); }

  // Wait for both servers' normal background schedulers to expand the fixture guide.
  for (const base of [tsBase, rustBase]) {
    let expanded = false;
    const deadline = Date.now() + 22_000;
    while (Date.now() < deadline) {
      const response = await call(base, "/api/recordings");
      assert.equal(response.status, 200);
      const series = (await response.json()).recordings.filter((candidate: { ruleId: number }) =>
        candidate.ruleId === repeated.ruleId);
      if (series.length > 1) {
        expanded = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(expanded, "the background scheduler did not expand the upcoming series");
  }
  const expanded = await compare("/api/recordings");
  assert.deepEqual(expanded.rules, [rule]);
  const airings = expanded.recordings.filter((candidate: { ruleId: number }) => candidate.ruleId === repeated.ruleId);
  assert.deepEqual(airings.map(({ start, stop, status }: { start: number; stop: number; status: string }) =>
    [start, stop, status]), [
    [next - 30_000, next + 105_000, "scheduled"],
    [advertised - 30_000, advertised + 105_000, "scheduled"],
  ]);
  await compare("/api/v1/recordings/" + airings[0].id, "DELETE");
  await compare("/api/v1/recordings/rules/" + repeated.ruleId, "DELETE");
  const cancelledSeries = await compare("/api/recordings");
  assert.deepEqual(cancelledSeries.rules, []);
  assert.equal(cancelledSeries.recordings.find((row: { id: number }) => row.id === airings[0].id).status, "cancelled");
  assert.equal(cancelledSeries.recordings.find((row: { id: number }) => row.id === repeated.id).status, "scheduled");

  const displaced = join(root, "media-unavailable");
  renameSync(media, displaced);
  try {
    for (const base of [tsBase, rustBase]) {
      const scan = await call(base, "/api/scan", "POST");
      assert.equal(scan.status, 503, "all configured library roots are unavailable");
      await scan.json();
      const item = await call(base, "/api/media/1");
      assert.equal(item.status, 200);
      assert.equal((await item.json()).id, 1, "an unavailable share must not erase its catalog");
    }
  } finally {
    renameSync(displaced, media);
  }
  await compare("/api/scan", "POST");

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

  const limited = await compare("/api/profiles", "POST", { name: "Fixture playback limits" });
  const limitedPath = "/api/profiles/" + limited.id;
  await compare(limitedPath, "PUT", { hoursFrom: 8 });
  await compare(limitedPath, "PUT", { maxStreams: 0 });
  const limit = await compare(limitedPath, "PUT", { maxStreams: 1, maxHeight: 720 });
  assert.deepEqual([limit.maxStreams, limit.maxHeight, limit.hoursFrom], [1, 720, null]);
  const futureHour = (new Date().getHours() + 2) % 24;
  await Promise.all([tsBase, rustBase].map(async base => {
    const ticket = await call(base, "/api/invites", "POST", { profileId: limited.id, maxUses: 2 });
    assert.equal(ticket.status, 200);
    const invite = await ticket.json();
    const join = async (name: string) => {
      const response = await call(base, "/api/v1/invites/redeem", "POST", { code: invite.code, name }, null);
      assert.equal(response.status, 200);
      return (await response.json()).token;
    };
    try {
      const first = await join("Limited fixture one");
      const second = await join("Limited fixture two");
      const play = async (token: string, status: number) => {
        const response = await call(base, "/api/v1/media/1/playback", "POST", {}, token);
        assert.equal(response.status, status);
        return response.json();
      };
      assert.equal((await play(first, 200)).mode, "direct");
      assert.match((await play(second, 429)).error, /1 device at once/);
      assert.equal((await play(first, 200)).mode, "direct");
      const hours = await call(base, limitedPath, "PUT", { maxStreams: null, hoursFrom: futureHour, hoursTo: (futureHour + 1) % 24 });
      assert.equal(hours.status, 200);
      await hours.arrayBuffer();
      assert.match((await play(first, 403)).error, /can play between/);
      const unlocked = await call(base, limitedPath, "PUT", { hoursFrom: null, hoursTo: null });
      assert.equal(unlocked.status, 200);
      await unlocked.arrayBuffer();
      assert.equal((await play(second, 200)).mode, "direct");
    } finally {
      const deleted = await call(base, "/api/invites/" + invite.id, "DELETE");
      assert.equal(deleted.status, 200);
      await deleted.arrayBuffer();
    }
  }));
  compared += 11;
  await compare(limitedPath, "DELETE");

  // Exercise video history and Continue on a separate profile, leaving the original playback state intact.
  const lifecycle = await compare("/api/v1/profiles", "POST", { name: "Fixture history lifecycle" });
  const onProfile = (path: string, method = "GET", body?: unknown) =>
    compare(path, method, body, admin, lifecycle.id);
  const originalHistory = await compare("/api/history");
  const originalWatchlist = await compare("/api/v1/watchlist");
  await onProfile("/api/v1/media/1/progress", "PUT", { pos: 31, duration: 100 });
  assert.equal((await onProfile("/api/continue"))[0].progress.pos, 31);
  assert.equal((await onProfile("/api/v1/history"))[0].id, 1);
  await onProfile("/api/watchlist/1", "PUT");
  assert.equal((await onProfile("/api/v1/watchlist"))[0].id, 1);
  assert.deepEqual(await onProfile("/api/v1/history/1", "DELETE"), { removed: 1 });
  assert.deepEqual(await onProfile("/api/history/1", "DELETE"), { removed: 0 });
  assert.deepEqual(await onProfile("/api/v1/continue"), []);
  assert.deepEqual(await onProfile("/api/history"), []);
  assert.equal((await onProfile("/api/watchlist"))[0].id, 1, "history removal leaves the watchlist intact");

  await onProfile("/api/media/1/watched", "POST", { watched: true });
  assert.equal((await onProfile("/api/v1/history"))[0].progress.watched, true);
  assert.deepEqual(await onProfile("/api/v1/continue"), []);
  await onProfile("/api/v1/media/1/watched", "POST", { watched: false });
  assert.deepEqual(await onProfile("/api/history"), []);
  await onProfile("/api/media/1/progress", "PUT", { pos: 43, duration: 100 });
  assert.equal((await onProfile("/api/v1/continue"))[0].progress.pos, 43);
  assert.deepEqual(await onProfile("/api/v1/history", "DELETE"), { removed: 1 });
  assert.deepEqual(await onProfile("/api/history", "DELETE"), { removed: 0 });
  assert.deepEqual(await onProfile("/api/v1/continue"), []);
  await onProfile("/api/v1/watchlist/1", "DELETE");
  assert.deepEqual(await onProfile("/api/watchlist"), []);
  assert.deepEqual(await compare("/api/history"), originalHistory, "the original profile's history is unchanged");
  assert.deepEqual(await compare("/api/v1/watchlist"), originalWatchlist, "the original profile's watchlist is unchanged");
  const listIds = (detail: { items: { id: number }[] }) => detail.items.map(({ id }) => id);
  const expectStatus = async (path: string, method: string, status: number, profile?: number, body?: unknown) => {
    for (const base of [tsBase, rustBase]) {
      const response = await call(base, path, method, body, admin, profile);
      assert.equal(response.status, status, method + " " + path);
      await response.arrayBuffer();
    }
    compared++;
  };

  const originalPlaylists = await compare("/api/playlists");
  const playlist = await onProfile("/api/v1/playlists", "POST", { name: "Fixture order" });
  const playlistPath = "/api/v1/playlists/" + playlist.id;
  assert.deepEqual(await onProfile(playlistPath + "/items", "POST", { ids: [1, 2, 1, 9999] }), { added: 2 });
  assert.deepEqual(listIds(await onProfile(playlistPath)), [1, 2]);
  await onProfile(playlistPath + "/order", "PUT", { ids: [2, 2, 9999] });
  await onProfile(playlistPath, "PUT", { name: "Renamed fixture playlist" });
  const reorderedPlaylist = await onProfile(playlistPath);
  assert.equal(reorderedPlaylist.name, "Renamed fixture playlist");
  assert.deepEqual(listIds(reorderedPlaylist), [2, 1]);
  await expectStatus(playlistPath, "GET", 404, ownerId);
  await expectStatus(playlistPath, "PUT", 404, ownerId, { name: "Other profile" });
  await expectStatus(playlistPath + "/order", "PUT", 404, ownerId, { ids: [1] });
  await expectStatus(playlistPath + "/items/2", "DELETE", 404, ownerId);
  await expectStatus(playlistPath, "DELETE", 404, ownerId);
  assert.deepEqual(await onProfile(playlistPath), reorderedPlaylist);
  await onProfile(playlistPath + "/items/2", "DELETE");
  assert.deepEqual(listIds(await onProfile(playlistPath)), [1]);
  await expectStatus(playlistPath + "/items/2", "DELETE", 404, lifecycle.id);
  await onProfile(playlistPath, "DELETE");
  assert.deepEqual(await onProfile("/api/playlists"), []);
  assert.deepEqual(await compare("/api/v1/playlists"), originalPlaylists);

  const originalCollections = await compare("/api/collections");
  const collection = await compare("/api/v1/collections", "POST", { name: "Fixture shared visibility" });
  const collectionPath = "/api/v1/collections/" + collection.id;
  assert.deepEqual(await compare(collectionPath + "/items", "POST", { ids: [privateMovie.id, 2, 1, 1] }), { added: 3 });
  assert.deepEqual(listIds(await compare(collectionPath)), [2, 1]);
  assert.deepEqual(listIds(await compare(collectionPath, "GET", undefined, admin, ownerId)), [privateMovie.id, 2, 1]);
  assert.deepEqual(await compare(collectionPath, "PUT", { name: "fILMS" }), { error: "a collection with that name exists" });
  assert.equal((await compare(collectionPath)).name, "Fixture shared visibility");
  await compare(collectionPath, "PUT", { name: "Renamed fixture collection" });
  await expectStatus(collectionPath, "PUT", 403, 2, { name: "Forbidden change" });
  await expectStatus(collectionPath + "/items/2", "DELETE", 403, 2);
  const renamedCollection = await compare(collectionPath);
  assert.equal(renamedCollection.name, "Renamed fixture collection");
  assert.deepEqual(listIds(renamedCollection), [2, 1]);
  await compare("/api/collections/" + collection.id + "/items/2", "DELETE");
  assert.deepEqual(listIds(await compare(collectionPath)), [1]);
  await compare(collectionPath, "DELETE");
  await expectStatus(collectionPath, "GET", 404);
  assert.deepEqual(await compare("/api/v1/collections"), originalCollections);

  await compare("/api/v1/profiles/" + lifecycle.id, "DELETE");

  // The preceding capture exists in the Rust catalog already. Both servers need
  // to finish indexing and probing it before the next paired scan.
  for (const [base, path, expectedAdded] of [[tsBase, baselineDb, 1], [rustBase, rustDb, 0]] as const) {
    const catchupScan = await call(base, "/api/v1/scan", "POST");
    assert.equal(catchupScan.status, 200);
    assert.equal((await catchupScan.json()).added, expectedAdded);
    const catalog = openDb(path);
    try {
      assert.equal(catalog.prepare("SELECT probed FROM media WHERE path = ?")
        .get(join(media, "Recordings", recorded.file))?.probed, 1);
    } finally {
      catalog.close();
    }
  }
  const episodePaths = ["Crossover.Alpha.2022.S01E01.mp4", "Crossover.Beta.2024.S01E02.mp4"]
    .map(name => join(media, name));
  for (const path of episodePaths) cpSync(movie, path);
  await compare("/api/v1/scan", "POST");
  const episodes = episodePaths.map(path => db!.prepare(
    "SELECT id, show_key AS key, year, episode FROM media WHERE path = ?",
  ).get(path) as { id: number; key: string; year: number; episode: number });
  const [target, sourceEpisode] = episodes;
  assert.ok(target && sourceEpisode);
  assert.notEqual(target.key, sourceEpisode.key);
  assert.deepEqual(episodes.map(({ episode }) => episode), [1, 2]);

  const groupPath = (key: string) => "/api/v1/shows/" + encodeURIComponent(key);
  const episodeIds = async (key: string) => (await compare(groupPath(key))).seasons.flatMap(
    ({ episodes }: { episodes: { id: number }[] }) => episodes.map(({ id }) => id),
  );
  const episodePath = "/api/v1/media/" + sourceEpisode.id;
  assert.deepEqual(await episodeIds(target.key), [target.id]);
  assert.deepEqual(await episodeIds(sourceEpisode.key), [sourceEpisode.id]);
  await expectStatus(episodePath + "/merge", "POST", 403, 2, { into: target.id });
  await expectStatus(episodePath + "/merge", "POST", 404, undefined, { into: sourceEpisode.id });
  await expectStatus(episodePath + "/merge", "POST", 404, undefined, { into: 99999 });
  assert.deepEqual(await compare(episodePath + "/edits"), {});
  assert.deepEqual(await episodeIds(sourceEpisode.key), [sourceEpisode.id]);

  await compare(episodePath + "/merge", "POST", { into: target.id });
  const mergedEdit = await compare(episodePath + "/edits");
  assert.equal(mergedEdit.showKey, target.key);
  assert.equal(mergedEdit.year, target.year);
  await compare("/api/scan", "POST");
  assert.deepEqual(await episodeIds(target.key), [target.id, sourceEpisode.id]);
  await expectStatus(groupPath(sourceEpisode.key), "GET", 404);

  await compare(episodePath + "/split", "POST");
  const splitKey = "split-" + sourceEpisode.id;
  await compare("/api/v1/scan", "POST");
  assert.deepEqual(await episodeIds(target.key), [target.id]);
  assert.deepEqual(await episodeIds(splitKey), [sourceEpisode.id]);
  assert.equal((await compare(episodePath + "/edits")).showKey, splitKey);
  await compare(episodePath + "/edits", "PUT", { showKey: null, year: null });
  await compare("/api/scan", "POST");
  assert.deepEqual(await compare(episodePath + "/edits"), {});
  assert.deepEqual(await episodeIds(sourceEpisode.key), [sourceEpisode.id]);
  await expectStatus(groupPath(splitKey), "GET", 404);

  // Use different generated files for each server because this API deletes from disk.
  const removalId = 90001, preservedId = 90002, missingId = 90003;
  const removalPath = "/api/v1/media/" + removalId;
  const removalCases = [[baselineDb, "typescript"], [rustDb, "rust"]].map(([databasePath, implementation]) => {
    const dir = join(media, "fixture-removal-" + implementation);
    mkdirSync(dir);
    const file = join(dir, "Disposable.2025.mp4");
    const sibling = join(dir, "Disposable.2025.mkv");
    const sidecar = join(dir, "Disposable.2025.en.srt");
    const unrelated = join(dir, "other.srt");
    for (const path of [file, sibling]) cpSync(movie, path);
    for (const path of [sidecar, unrelated]) writeFileSync(path, "fixture subtitle");
    const database = openDb(databasePath);
    try {
      const insert = database.prepare(
        "INSERT INTO media(id,path,title,kind,year,size,duration,probed) VALUES (?,?,?,'video',2025,?,2,1)",
      );
      insert.run(removalId, file, "Fixture removal", readFileSync(file).length);
      insert.run(preservedId, sibling, "Fixture sibling", readFileSync(sibling).length);
      insert.run(missingId, join(dir, "already-missing.mp4"), "Fixture missing", 0);
    } finally {
      database.close();
    }
    return { databasePath, file, sibling, sidecar, unrelated };
  });
  await compare(removalPath + "/progress", "PUT", { pos: 1, duration: 2 });
  await compare("/api/watchlist/" + removalId, "PUT");
  await compare("/api/v1/playlists/1/items", "POST", { ids: [removalId] });
  await compare("/api/v1/collections/1/items", "POST", { ids: [removalId] });
  const relatedRows = (databasePath: string) => {
    const database = openDb(databasePath);
    try {
      return ["progress", "watchlist", "playlist_items", "collection_items"].map(table =>
        database.prepare("SELECT count(*) AS n FROM " + table + " WHERE media_id = ?").get(removalId)?.n,
      );
    } finally {
      database.close();
    }
  };
  await expectStatus(removalPath, "DELETE", 403, 2);
  const originalBytes = readFileSync(movie);
  for (const fixture of removalCases) {
    assert.deepEqual(readFileSync(fixture.file), originalBytes);
    assert.equal(readFileSync(fixture.sidecar, "utf8"), "fixture subtitle");
    assert.deepEqual(relatedRows(fixture.databasePath), [1, 1, 1, 1]);
  }
  assert.deepEqual(await compare(removalPath, "DELETE"), { ok: true });
  await expectStatus(removalPath, "GET", 404);
  await expectStatus(removalPath, "DELETE", 404);
  assert.deepEqual(await compare("/api/media/" + missingId, "DELETE"), { ok: true });
  await expectStatus("/api/v1/media/" + missingId, "GET", 404);
  await expectStatus("/api/v1/media/" + preservedId, "GET", 200);
  for (const fixture of removalCases) {
    assert.equal(existsSync(fixture.file), false);
    assert.equal(existsSync(fixture.sidecar), false);
    assert.deepEqual(readFileSync(fixture.sibling), originalBytes);
    assert.equal(readFileSync(fixture.unrelated, "utf8"), "fixture subtitle");
    assert.deepEqual(relatedRows(fixture.databasePath), [0, 0, 0, 0]);
  }

  const artFolder = join(media, "Fixture Covers"), emptyArtFolder = join(media, "Fixture Without Covers");
  for (const folder of [artFolder, emptyArtFolder]) mkdirSync(folder);
  const embeddedTrack = join(artFolder, "embedded.flac");
  const folderTrack = join(artFolder, "folder.flac");
  const emptyArtTrack = join(emptyArtFolder, "plain.flac");
  const audio = ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1"];
  const embeddedImage = join(root, "embedded-cover.jpg");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=600x300:d=1", "-frames:v", "1",
    "-threads", "1", embeddedImage], { timeout: 30_000 });
  execFileSync("ffmpeg", [...audio, "-i", embeddedImage, "-map", "0:a", "-map", "1:v", "-c:a", "flac",
    "-c:v", "copy", "-disposition:v", "attached_pic", embeddedTrack], { timeout: 30_000 });
  for (const path of [folderTrack, emptyArtTrack]) execFileSync("ffmpeg", [...audio, "-c:a", "flac", path]);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90", "-frames:v", "1", "-threads", "1", join(artFolder, "Folder.JPG")]);
  const artCases = [
    { id: 90101, path: embeddedTrack, album: "Fixture Embedded Cover", dimensions: [500, 250], channel: 0 as const },
    { id: 90102, path: folderTrack, album: "Fixture Folder Cover", dimensions: [160, 90], channel: 2 as const },
    { id: 90103, path: emptyArtTrack, album: "Fixture Missing Cover", dimensions: null, channel: 0 as const },
  ];
  for (const path of [baselineDb, rustDb]) {
    const fixture = openDb(path);
    try {
      const insert = fixture.prepare("INSERT INTO media(id,path,title,kind,album,size,duration,probed) VALUES (?,?,?,'audio',?,?,1,1)");
      for (const item of artCases) insert.run(item.id, item.path, item.album, item.album, statSync(item.path).size);
    } finally {
      fixture.close();
    }
  }
  const artwork = async (base: string, path: string, method: "GET" | "HEAD", status: number) => {
    const response = await call(base, path, method, undefined, null);
    assert.equal(response.status, status, `${method} ${path.split("?")[0]}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (method === "HEAD" || status === 404) assert.equal(bytes.length, 0);
    if (status === 200) {
      assert.equal(response.headers.get("content-type"), "image/jpeg");
      assert.equal(response.headers.get("cache-control"), "private, max-age=86400");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      if (method === "GET") assert.equal(response.headers.get("content-length"), String(bytes.length));
    }
    return { bytes, length: response.headers.get("content-length") };
  };
  for (const item of artCases) {
    const isCovered = item.dimensions !== null;
    const status = isCovered ? 200 : 404;
    const covers = await Promise.all([tsBase, rustBase].map(async (base, index) => {
      const cache = join(root, ["ts-data", "rs-data"][index], "art");
      for (const prefix of ["/api", "/api/v1"]) {
        await artwork(base, `${prefix}/art/${item.id}?exp=0&sig=expired`, "HEAD", 401);
        await artwork(base, `${prefix}/art/${item.id}`, "GET", 401);
      }
      assert.equal(existsSync(join(cache, `${item.id}.jpg`)), false);
      assert.equal(existsSync(join(cache, `${item.id}.none`)), false);
      const album = (await document(base, "/api/music/albums")).find((album: { album: string }) => album.album === item.album);
      assert.ok(album?.art);
      const query = new URL(album.art, base).search;
      const cold = await artwork(base, `/api/v1/art/${item.id}${query}`, "HEAD", status);
      const warm = await artwork(base, `/api/art/${item.id}${query}`, "GET", status);
      const warmHead = await artwork(base, `/api/art/${item.id}${query}`, "HEAD", status);
      const repeated = await artwork(base, `/api/v1/art/${item.id}${query}`, "GET", status);
      assert.deepEqual(repeated, warm);
      if (item.dimensions) {
        assert.equal(cold.length, warm.length);
        assert.equal(warmHead.length, warm.length);
        checkThumbnail(warm.bytes, item.dimensions[0], item.dimensions[1], item.channel);
        assert.deepEqual(readFileSync(join(cache, `${item.id}.jpg`)), warm.bytes);
      } else {
        assert.equal(statSync(join(cache, `${item.id}.none`)).size, 0);
      }
      return warm.bytes;
    }));
    assert.deepEqual(covers[0], covers[1]);
    compared += 8;
  }
  console.log("Signed artwork matched embedded and folder covers, cache state, HEAD metadata and missing artwork across both API prefixes");

  const albumFolder = join(media, "Private Album Fixture");
  mkdirSync(albumFolder);
  const artist = "Ångström / % +", albumTitle = "Disc #1? & live";
  const privateAlbum = await compare("/api/libraries", "POST", { name: "Private album fixture", path: albumFolder });
  await compare(`/api/libraries/${privateAlbum.id}`, "PATCH", { ownerProfile: ownerId });
  const albumRows = [
    { id: 90204, title: "Equal title", track: 1, missing: 0 },
    { id: 90202, title: "Untitled track number", track: null, missing: 0 },
    { id: 90201, title: "Last song", track: 2, missing: 0 },
    { id: 90203, title: "Equal title", track: 1, missing: 0 },
    { id: 90205, title: "Offline track", track: 0, missing: 1 },
  ];
  for (const row of albumRows) if (!row.missing) cpSync(embeddedTrack, join(albumFolder, `${row.id}.flac`));
  for (const path of [baselineDb, rustDb]) {
    const fixture = openDb(path);
    try {
      const insert = fixture.prepare(`INSERT INTO media(id,path,title,kind,artist,album,track,size,duration,probed,missing)
        VALUES (?,?,?,'audio',?,?,?,?,120,1,?)`);
      for (const row of albumRows) insert.run(row.id, join(albumFolder, `${row.id}.flac`), row.title,
        artist, albumTitle, row.track, row.missing ? 0 : statSync(embeddedTrack).size, row.missing);
    } finally {
      fixture.close();
    }
  }
  const queueOrder = [90202, 90203, 90204, 90201];
  const played = { pos: 20, duration: 120 };
  await compare("/api/media/90203/progress", "PUT", played, admin, ownerId);
  const albumKey = `${artist}\u0001${albumTitle}`;
  const albumDetails = (prefix: string) => `${prefix}/music/albums/${encodeURIComponent(albumKey)}`;
  const pairedOwnerTokens = await Promise.all([tsBase, rustBase].map(async base => {
    const started = await (await call(base, "/api/pair/start", "POST", { name: "Fixture album owner" }, null)).json();
    assert.equal((await call(base, "/api/pair/approve", "POST", { code: started.code, profileId: ownerId })).status, 200);
    const device = await (await call(base, "/api/pair/poll", "POST", { code: started.code, pollSecret: started.pollSecret }, null)).json();
    assert.equal(device.status, "approved");
    const identity = await (await call(base, "/api/me", "GET", undefined, device.token)).json();
    assert.equal(identity.profile, ownerId);
    return device.token as string;
  }));
  for (const prefix of ["/api", "/api/v1"]) {
    const tracksPath = albumDetails(prefix);
    assert.deepEqual(await compare(tracksPath), [], "a private album is hidden from the other profile");
    const queues = await Promise.all([tsBase, rustBase].map(async (base, index) => {
      const token = pairedOwnerTokens[index];
      const summaryResponse = await call(base, `${prefix}/music/albums`, "GET", undefined, token);
      assert.equal(summaryResponse.status, 200);
      const summary = (await summaryResponse.json()).find((entry: { key: string }) => entry.key === albumKey);
      assert.ok(summary);
      assert.deepEqual({ artist: summary.artist, album: summary.album, tracks: summary.tracks, duration: summary.duration, firstId: summary.firstId },
        { artist, album: albumTitle, tracks: 4, duration: 480, firstId: 90201 });
      const detail = await call(base, tracksPath, "GET", undefined, token);
      assert.equal(detail.status, 200);
      const body = await detail.text();
      const head = await call(base, tracksPath, "HEAD", undefined, token);
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-length"), String(Buffer.byteLength(body)));
      assert.equal(await head.text(), "");
      const tracks = JSON.parse(body);
      assert.deepEqual(tracks.map((track: { id: number }) => track.id), queueOrder);
      assert.deepEqual(tracks[1].progress, { ...played, watched: false, resumable: true });
      const summaryCover = new URL(summary.art, base);
      assert.equal(summaryCover.pathname, "/api/art/90201");
      await artwork(base, `${prefix}/art/90201${summaryCover.search}`, "HEAD", 200);
      const normalized = [];
      for (const { art, ...track } of tracks) {
        const cover = new URL(art, base);
        assert.equal(cover.pathname, `/api/art/${track.id}`);
        assert.ok(cover.searchParams.get("sig"));
        const path = `${prefix}/art/${track.id}`;
        const signed = await artwork(base, path + cover.search, "GET", 200);
        const ownerCover = await call(base, path, "GET", undefined, token);
        assert.equal(ownerCover.status, 200);
        assert.deepEqual(Buffer.from(await ownerCover.arrayBuffer()), signed.bytes);
        const hidden = await call(base, path);
        assert.equal(hidden.status, 404);
        assert.equal((await hidden.arrayBuffer()).byteLength, 0);
        normalized.push({ ...track, cover: signed.bytes });
      }
      return normalized;
    }));
    assert.deepEqual(queues[0], queues[1]);
    compared += 16;
  }
  console.log("The private album kept the same queue order and working signed artwork on both API prefixes");

  const languageFixture = join(media, "Language.Policy.Fixture.mkv");
  execFileSync("ffmpeg", ["-v", "error", "-i", join(media, "Long.Fixture.2024.mp4"), "-i", subtitles,
    "-map", "0:v:0", "-map", "0:a", "-map", "1:s:0", "-map", "1:s:0", "-map", "1:s:0",
    "-metadata:s:s:0", "language=eng", "-metadata:s:s:0", "title=English SDH",
    "-metadata:s:s:1", "language=eng", "-metadata:s:s:2", "language=spa",
    "-disposition:s:0", "forced+hearing_impaired", "-disposition:s:1", "forced", "-disposition:s:2", "0",
    "-c", "copy", "-t", "10", languageFixture]);
  const languageId = 90210;
  for (const path of [baselineDb, rustDb]) {
    const fixture = openDb(path);
    try {
      fixture.prepare("INSERT INTO media (id,path,title,kind,size) VALUES (?,?,'Language policy fixture','video',?)")
        .run(languageId, languageFixture, statSync(languageFixture).size);
    } finally { fixture.close(); }
  }
  const initialSettings = await compare("/api/settings");
  const { id: languageProfile } = await compare("/api/profiles", "POST", { name: "Language policy fixture" });
  const languageSettings = (prefix: string, update: unknown) => compare(prefix + "/settings", "PUT", update, admin, languageProfile);
  for (const prefix of ["/api", "/api/v1"]) {
    await languageSettings(prefix, { audioMode: "language", audioLang: "fr", subMode: "foreign", subLang: "en" });
    const configured = await compare(prefix + "/settings", "GET", undefined, admin, languageProfile);
    for (const base of [tsBase, rustBase]) {
      const response = await call(base, prefix + "/settings", "PUT", { audioLang: "en", subLang: "en-US" }, admin, languageProfile);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "bad subLang" });
    }
    compared++;
    assert.deepEqual(await compare(prefix + "/settings", "GET", undefined, admin, languageProfile), configured);

    const checkSelection = async (mode: string, audio: number, subtitle: number | null, audioIndex?: number) => {
      for (const base of [tsBase, rustBase]) {
        const response = await call(base, `${prefix}/media/${languageId}/playback`, "POST", {
          caps: { containers: ["mkv"], video: ["h264"], audio: ["aac"] }, audioIndex,
        }, admin, languageProfile);
        assert.equal(response.status, 200);
        const offer = await response.json();
        try {
          assert.equal(offer.mode, mode);
          assert.equal(offer.audioIndex, audio);
          assert.equal(offer.subtitleIndex, subtitle, "matching forced tracks fall back to stream order");
          assert.deepEqual(offer.subtitles.map((item: { index: number; lang: string; forced: boolean; sdh: boolean }) =>
            [item.index, item.lang, item.forced, item.sdh]), [[3, "eng", true, true], [4, "eng", true, false], [5, "spa", false, false]]);
        } finally {
          if (offer.sid) assert.equal((await call(base, prefix + "/hls/" + offer.sid, "DELETE", undefined, admin, languageProfile)).status, 200);
        }
      }
      compared++;
    };
    await checkSelection("hls", 2, 3);
    await checkSelection("direct", 1, null, 1);
    await languageSettings(prefix, { subMode: "learn", subLearned: "es" });
    await checkSelection("hls", 2, 5);
    await languageSettings(prefix, { subMode: "off" });
    await checkSelection("hls", 2, null);
    assert.deepEqual(await compare(prefix + "/settings"), initialSettings, "language changes stay with the selected profile");
  }
  const finalLanguageSettings = await compare("/api/settings", "GET", undefined, admin, languageProfile);
  for (const prefix of ["/api", "/api/v1"]) {
    for (const [index, base] of bases.entries()) {
      const connection = index === 0 ? db! : openDb(rustDb);
      connection.exec(`CREATE TRIGGER fixture_preference_failure BEFORE INSERT ON settings
        WHEN NEW.k = 'pref_${languageProfile}_subLang' BEGIN SELECT RAISE(ABORT, 'fixture preference write failed'); END`);
      try {
        const error = await call(base, prefix + "/settings", "PUT", { audioMode: "original", subLang: "fr" }, admin, languageProfile);
        assert.equal(error.status, 500);
        await error.arrayBuffer();
      } finally {
        connection.exec("DROP TRIGGER fixture_preference_failure");
        if (index !== 0) connection.close();
      }
    }
    compared++;
    assert.deepEqual(await compare(prefix + "/settings", "GET", undefined, admin, languageProfile), finalLanguageSettings,
      "the failed subtitle write also rolls back the audio preference");
    assert.deepEqual(await languageSettings(prefix, { audioMode: "language" }), finalLanguageSettings);
  }
  console.log("Profile language preferences selected audio and subtitles with identical results through both prefixes");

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
      if (path === rustDb) {
        const preferences = await call(address, "/api/settings", "GET", undefined, admin, languageProfile);
        assert.equal(preferences.status, 200);
        assert.deepEqual(await preferences.json(), finalLanguageSettings);
      }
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
