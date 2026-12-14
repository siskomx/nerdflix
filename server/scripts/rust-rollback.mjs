// Local, isolated Docker upgrade and rollback exercise. Never uses .env or existing volumes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";

const rust = process.env.NERDFLIX_TEST_IMAGE;
const node = process.env.NERDFLIX_NODE_IMAGE;
assert.ok(rust && node, "Set NERDFLIX_TEST_IMAGE and NERDFLIX_NODE_IMAGE to local images");
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 60000 }).trim();
const volumes = [],
  admin = randomUUID();
let server, base, device;
function volume() {
  const name = docker("volume", "create", "nerdflix-trial-" + randomUUID());
  volumes.push(name);
  return name;
}
function clone(source) {
  assert.ok(!server, "Stop the writer before copying SQLite and its WAL");
  const target = volume();
  docker(
    "run",
    "--rm",
    "--network",
    "none",
    "--user",
    "0",
    "-v",
    source + ":/source:ro",
    "-v",
    target + ":/target",
    "--entrypoint",
    "cp",
    rust,
    "-a",
    "/source/.",
    "/target/",
  );
  return target;
}
async function start(image, data) {
  assert.ok(!server);
  server = docker(
    "run",
    "-d",
    "--publish",
    "127.0.0.1::8080",
    "-v",
    data + ":/data",
    "-e",
    "ADMIN_TOKEN=" + admin,
    "-e",
    "DB_PATH=/data/library.db",
    "-e",
    "MEDIA_ROOT=/data/media",
    "-e",
    "DATA_DIR=/data",
    "-e",
    "HW_ENCODER=off",
    image,
  );
  base = "http://" + docker("port", server, "8080/tcp");
  for (let i = 0; i < 120; i++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1000);
    try {
      const ready = await fetch(base + "/api/health", { signal: controller.signal }).then(
        (r) => r.ok,
        () => false,
      );
      if (ready) return;
    } finally {
      clearTimeout(timeout);
    }
    await wait(250);
  }
  throw Error("startup timed out on " + image);
}
function stop() {
  docker("stop", "-t", "15", server);
  docker("rm", server);
  server = undefined;
}
async function api(path, method = "GET", body, token = admin) {
  const r = await fetch(base + "/api/" + path, {
    method,
    headers: { authorization: "Bearer " + token, ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(r.status, 200, path);
  return r.json();
}
async function check(position) {
  assert.equal((await api("me", "GET", undefined, device)).profile, 1);
  assert.equal((await api("media/1")).progress.pos, position);
  assert.equal(
    (await api("watchlist")).some((item) => item.id === 1),
    true,
  );
  assert.ok((await api("profiles")).some((p) => p.name === "Test profile"));
  const link = await api("media/1/playback", "POST", {});
  assert.equal(link.mode, "direct");
  const chunk = await fetch(base + link.url, {
    headers: { Range: "bytes=0-63" },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(chunk.status, 206);
  assert.equal((await chunk.arrayBuffer()).byteLength, 64);
}
try {
  const original = volume();
  await start(node, original);
  docker("exec", server, "mkdir", "-p", "/data/media");
  docker(
    "exec",
    server,
    "ffmpeg",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=s=160x90:r=10",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=420",
    "-t",
    "100",
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    "/data/media/Test.2025.mp4",
  );
  assert.equal((await api("scan", "POST", {})).scanned, 1);
  const pair = await api("pair/start", "POST", { name: "Trial device" });
  await api("pair/approve", "POST", { code: pair.code });
  device = (await api("pair/poll", "POST", { code: pair.code, pollSecret: pair.pollSecret })).token;
  assert.ok(device);
  await api("profiles", "POST", { name: "Test profile" });
  await api("watchlist/1", "PUT");
  await api("media/1/progress", "PUT", { pos: 23, duration: 100 });
  await check(23);
  stop();
  const candidate = clone(original);
  await start(rust, candidate);
  await check(23);
  await api("media/1/progress", "PUT", { pos: 52, duration: 100 });
  await check(52);
  stop();
  await start(node, candidate);
  await check(52);
  await api("media/1/progress", "PUT", { pos: 65, duration: 100 });
  await check(65);
  stop();
  await start(node, clone(original));
  await check(23);
  stop();
  console.log(
    "Docker rollback passed. Original 23s, Rust 52s, Node reopened 52s and wrote 65s, restored clone 23s.",
  );
} finally {
  if (server) docker("rm", "-f", server);
  for (const id of volumes) docker("volume", "rm", id);
}
