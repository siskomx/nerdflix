import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = process.env.RUST_ANYTHING_BIN || "rust-anything";
const image = process.env.NERDFLIX_TEST_IMAGE;
if (image) assert.match(image, /^[a-zA-Z0-9][a-zA-Z0-9.:_/@-]*$/);
const exe = process.platform === "win32" ? "candidate.exe" : "candidate";
const binary = resolve(process.env.NERDFLIX_RUST_BIN || join(root, "server-rust/target/debug/nerdflix-server" +
  (process.platform === "win32" ? ".exe" : "")));
const work = mkdtempSync(join(tmpdir(), "nerdflix-replay-"));
// An absent media root keeps Home disk statistics deterministic across runtimes.
const offlineMedia = "/nerdflix-fixture-offline-" + randomUUID();
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|pathext|systemroot|windir|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|comspec)$/i.test(key)));
Object.assign(env, {
  BIND: "127.0.0.1", DB_PATH: join(work, "rust.db"), HW_ENCODER: "off",
  WEB_DIR: join(root, "web"), MEDIA_ROOT: offlineMedia, DATA_DIR: join(work, "data"),
  HLS_DIR: join(work, "hls"), PUBLIC_URL: "http://nerdflix.test:8080",
});

function run(...args) {
  const out = spawnSync(cli, args, { cwd: work, env, encoding: "utf8", timeout: 120000 });
  if (out.error) throw out.error;
  const log = out.stdout + out.stderr;
  console.log(log.trim());
  assert.equal(out.status, 0, args.join(" "));
  return log;
}

try {
  assert.match(run("--version"), /rust-anything 5\.3\.1\b/);
  const fixture = new DatabaseSync(env.DB_PATH);
  fixture.exec("CREATE TABLE settings(k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  fixture.prepare("INSERT INTO settings VALUES ('admin_token_hash', ?)").run(
    createHash("sha256").update("fixture-only").digest("hex"));
  fixture.close();
  // Fresh server per prefix keeps the anonymous cases below the IP limit.
  for (const prefix of ["/api", "/api/v1"]) {
    const cases = [];
    for (const route of ["health", "me", "home", "settings", "movies", "shows", "search?q=test", "history", "watchlist",
      "continue", "collections", "playlists", "music/albums", "photos", "books", "games", "comics", "podcasts",
      "live/channels", "tv/favs", "recordings", "libraries", "agents", "remotes", "webhooks", "media/999"]) {
      const path = prefix + "/" + route;
      const name = (prefix.endsWith("v1") ? "v1-" : "api-") + route.replace(/[^a-z0-9]+/g, "-");
      cases.push({ name, method: "GET", path, headers: { Authorization: "Bearer fixture-only" } });
      if (!["health", "media/999"].includes(route)) cases.push({ name: name + "-anonymous", method: "GET", path });
    }
    const suite = prefix.endsWith("v1") ? "versioned" : "default";
    const dir = join(work, suite);
    mkdirSync(dir);
    if (image) env.FIXTURE_MOUNTS = "1";
    else copyFileSync(binary, join(dir, exe));
    writeFileSync(join(dir, "reference.cjs"), "import(" + JSON.stringify(new URL("rust-reference.mjs", import.meta.url).href) + ");");
    writeFileSync(join(dir, "requests.jsonl"), cases.map(c => JSON.stringify(c)).join("\n") + "\n");
    env.DATA_DIR = join(dir, "data");
    env.DB_PATH = join(dir, "rust.db");
    copyFileSync(join(work, "rust.db"), env.DB_PATH);
    run("app", "record", suite, "--http", "--inputs", join(dir, "requests.jsonl"), "--ready", "GET /api/health",
      "--no-traps", "--error-bodies", "exact", "--normalize", "key-order", "--", "node", "reference.cjs");
    assert.ok(existsSync(join(env.DATA_DIR, "authenticated")), "recording did not exercise authenticated access");
    const name = "nerdflix-replay-" + randomUUID();
    const build = image ? "docker run --rm --name " + name + " -p 127.0.0.1:{port}:8080 -e HW_ENCODER=off -e ADMIN_TOKEN=fixture-only -e MEDIA_ROOT=" + offlineMedia + " " + image : "./" + exe;
    try {
      for (const args of [[], ["--build", build]]) {
        const log = run("app", "replay", suite, ...args, "--redact");
        assert.ok(log.includes(cases.length + "/" + cases.length + " cases passed"), "incomplete HTTP corpus");
      }
    } finally {
      if (image) spawnSync("docker", ["rm", "-f", name], {timeout:30000});
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
