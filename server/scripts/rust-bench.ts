// Local comparison using one generated clip and 1,000 pre-indexed file entries.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { openDb, scan } from "../src/library.js";
import { probeFiles } from "../src/jobs.js";

const root = mkdtempSync(join(tmpdir(), "nerdflix-bench-"));
const media = join(root, "media"), seed = join(root, "seed.db");
const binary = resolve(process.env.NERDFLIX_RUST_BIN ?? "../server-rust/target/release/nerdflix-server" + (process.platform === "win32" ? ".exe" : ""));
const quantile = (values: number[], q: number) => values.slice().sort((a,b) => a-b)[Math.ceil(values.length*q)-1];
const mb = (pid: number) => {
  if (process.platform === "win32") return Number(execFileSync("powershell.exe", ["-NoProfile", "-Command", "(Get-Process -Id " + pid + ").WorkingSet64"])) / 1048576;
  if (process.platform === "linux") return Number(readFileSync("/proc/" + pid + "/status", "utf8").match(/VmRSS:\s+(\d+)/)?.[1]) / 1024;
  return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)])) / 1024;
};

async function measure(kind: string, trial: number) {
  const dir = join(root, kind + trial);
  mkdirSync(dir);
  const path = join(dir, "db.sqlite");
  copyFileSync(seed, path);
  const node = kind === "TypeScript";
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|comspec)$/i.test(key)));
  const start = performance.now();
  const child = spawn(node ? process.execPath : binary, node ? ["--import", "tsx", "scripts/rust-reference.mjs"] : [], {
    env: { ...env, BIND: "127.0.0.1", PORT: "0", HW_ENCODER: "off", DB_PATH: path, BENCH_DB: path,
      DATA_DIR: dir, HLS_DIR: join(dir, "hls"), MEDIA_ROOT: media, WEB_DIR: resolve("../web"), ADMIN_TOKEN: "fixture-only" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const base = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("startup timeout")), 30000);
      child.once("error", fail);
      child.once("close", () => { clearTimeout(timer); fail(new Error("early exit")); });
      createInterface({ input: child.stdout }).on("line", line => {
        const match = line.match(/^Nerdflix listening on (.*)$/);
        if (match) { clearTimeout(timer); ok("http://" + match[1]); }
      });
    });
    async function call(url: string, method = "GET", body?: object) {
      const res = await fetch(base + url, { method, headers: { authorization: "Bearer fixture-only", ...(body && { "content-type": "application/json" }) },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      if (res.status !== 200) throw new Error(url + " " + res.status + " " + await res.text());
      return res;
    }
    await (await call("/api/health")).json();
    const startup = performance.now() - start;
    await new Promise(r => setTimeout(r, 600));
    const idle = mb(child.pid!);
    const durations = [];
    for (let i = 0; i < 55; i++) {
      const t = performance.now();
      const result = await (await call("/api/search?q=Fixture")).json();
      if (i >= 5) durations.push(performance.now() - t);
      assert.ok(result.items.some((x: { id: number }) => x.id === 1));
    }
    const t = performance.now();
    const inventory = await (await call("/api/scan", "POST", {})).json();
    const scanMs = performance.now() - t;
    assert.equal(inventory.scanned, 1001);
    const h = performance.now();
    const session = await (await call("/api/media/1/playback", "POST", { forceTranscode: true })).json();
    const playlist = await (await call(session.url)).text();
    const segment = playlist.split(/\r?\n/).find((x: string) => /^seg\d+\.ts$/.test(x));
    assert.ok(segment);
    const bytes = await (await call("/api/hls/" + session.sid + "/" + segment)).arrayBuffer();
    assert.equal(new Uint8Array(bytes)[0], 0x47);
    const hls = performance.now() - h;
    await (await call("/api/hls/" + session.sid, "DELETE")).json();
    const result = { startup, idle, p50: quantile(durations, .5), p95: quantile(durations, .95), scanMs, hls };
    console.log(kind, trial, JSON.stringify(result, (_, v) => typeof v === "number" ? +v.toFixed(2) : v));
    return result;
  } finally {
    if (child.pid && child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }
}

try {
  mkdirSync(media);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=teal:s=320x180:r=24", "-t", "3", "-c:v", "libx264", join(media, "Fixture.2024.mp4")]);
  const db = openDb(seed);
  try {
    scan(media, db);
    await probeFiles(db);
    for (let i = 0; i < 1000; i++) writeFileSync(join(media, "Title." + i + ".mp4"), "");
    scan(media, db);
    db.exec("UPDATE media SET probed=1, partial=0");
  } finally { db.close(); }
  const samples = new Map<string, Awaited<ReturnType<typeof measure>>[]>();
  for (let i = 1; i <= 3; i++) {
    for (const kind of i % 2 ? ["Rust", "TypeScript"] : ["TypeScript", "Rust"]) {
      if (!samples.has(kind)) samples.set(kind, []);
      samples.get(kind)!.push(await measure(kind, i));
    }
  }
  for (const [kind, rows] of samples) {
    console.log(kind, "medians (ms, idle in MiB)", Object.fromEntries(Object.keys(rows[0]).map(k =>
      [k, +quantile(rows.map(r => r[k as keyof typeof r]), .5).toFixed(2)])));
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
