// Exercise a private release process or a disposable Rust container with generated media.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const root = fileURLToPath(new URL("../../", import.meta.url));
const rounds = Number(process.env.NERDFLIX_TEST_ROUNDS || 5);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
const work = mkdtempSync(join(tmpdir(), "nerdflix-load-"));
const media = join(work, "media"),
  clip = join(media, "Load.2025.mp4");
const admin = randomUUID(),
  name = "nerdflix-" + randomUUID();
const image = process.env.NERDFLIX_TEST_IMAGE;
const encoder = process.env.NERDFLIX_TEST_ENCODER || "libx264";
const binary = resolve(
  process.env.NERDFLIX_RUST_BIN ||
    join(root, "server-rust/target/release/nerdflix-server" + (process.platform === "win32" ? ".exe" : "")),
);
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 60000 }).trim();
let child, base, containerId;
const ff = (...args) => execFileSync("ffmpeg", ["-v", "error", ...args], { timeout: 30000 });
async function start() {
  const env = { ADMIN_TOKEN: admin, HW_ENCODER: encoder === "libx264" ? "off" : encoder };
  if (image) {
    const mountTest = process.env.NERDFLIX_TEST_FUSE === "1";
    containerId = docker(
      "run",
      "-d",
      "--name",
      name,
      "--publish",
      "127.0.0.1::8080",
      ...(mountTest
        ? ["--device=/dev/fuse", "--cap-add=SYS_ADMIN", "--security-opt=apparmor:unconfined"]
        : []),
      "-e",
      "ADMIN_TOKEN=" + admin,
      "-e",
      "HW_ENCODER=" + env.HW_ENCODER,
      "--mount",
      "type=bind,source=" + media + ",target=/media,readonly",
      image,
    );
    base = "http://" + docker("port", containerId, "8080/tcp");
  } else {
    const system = Object.fromEntries(
      Object.entries(process.env).filter(([k]) =>
        /^(path|pathext|systemroot|windir|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|comspec)$/i.test(
          k,
        ),
      ),
    );
    child = spawn(binary, [], {
      cwd: work,
      env: {
        ...system,
        ...env,
        BIND: "127.0.0.1",
        PORT: "0",
        DB_PATH: join(work, "library.db"),
        DATA_DIR: work,
        WEB_DIR: join(root, "web"),
        MEDIA_ROOT: media,
        HLS_DIR: work,
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    base = await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(Error("startup timeout")), 30000);
      child.once("error", fail);
      child.once("exit", () => {
        clearTimeout(timer);
        fail(Error("server exited"));
      });
      createInterface({ input: child.stdout }).on("line", (line) => {
        const m = line.match(/^Nerdflix listening on (.*)$/);
        if (m) {
          clearTimeout(timer);
          ok("http://" + m[1]);
        }
      });
    });
  }
  for (let n = 0; n < 100; n++) {
    if (
      await fetch(base + "/api/health", { signal: AbortSignal.timeout(1000) }).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await wait(150);
  }
  throw Error("health timeout");
}
async function request(path, method = "GET", payload, headers = {}, status = 200) {
  const r = await fetch(base + path, {
    method,
    headers: {
      authorization: "Bearer " + admin,
      ...headers,
      ...(payload ? { "content-type": "application/json" } : {}),
    },
    body: payload && JSON.stringify(payload),
    signal: AbortSignal.timeout(25000),
  });
  if (r.status !== status)
    throw Error(method + " " + path + " " + r.status + " " + (await r.text()).slice(0, 200));
  return r;
}
const json = async (...args) => (await request(...args)).json();
const create = async () => {
  const s = await json("/api/media/1/playback", "POST", { forceTranscode: true, maxHeight: 360 });
  assert.equal(s.encoder, encoder);
  return s;
};
async function play() {
  const s = await create();
  try {
    const list = await (await request(s.url)).text();
    const segment = list.split(/\r?\n/).find((x) => /^seg\d+\.ts$/.test(x));
    assert.ok(segment, list);
    const file = await request("/api/hls/" + s.sid + "/" + segment);
    const bytes = Buffer.from(await file.arrayBuffer());
    const frame = execFileSync(
      "ffmpeg",
      ["-v", "error", "-xerror", "-i", "pipe:0", "-frames:v", "1", "-f", "framemd5", "-"],
      { input: bytes, timeout: 20000 },
    );
    assert.match(frame.toString(), /^0,.*[a-f0-9]{32}$/m);
  } finally {
    await json("/api/hls/" + s.sid, "DELETE");
  }
  await (await request(s.url, "GET", undefined, {}, 404)).arrayBuffer();
}
try {
  mkdirSync(media);
  ff(
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x480:rate=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    process.env.NERDFLIX_TEST_WEB ? "35" : "10",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    clip,
  );
  const reference = readFileSync(clip);
  await start();
  assert.equal((await json("/api/scan", "POST", {})).scanned, 1);
  if (process.env.NERDFLIX_TEST_WEB) {
    const { webCheck } = await import("./rust-web.mjs");
    await webCheck(base, admin);
  }
  if (process.env.NERDFLIX_TEST_WEB !== "only") {
    const direct = await json("/api/media/1/playback", "POST", {});
    assert.equal(direct.mode, "direct");
    for (let round = 0; round < rounds; round++) {
      const startTime = performance.now();
      const jobs = [
        play(),
        play(),
        play(),
        ...Array.from({ length: 8 }, async (_, i) => {
          const off = ((round * 8 + i) * 4096) % (reference.length - 4096);
          const r = await request(
            direct.url,
            "GET",
            undefined,
            { Range: "bytes=" + off + "-" + (off + 4095) },
            206,
          );
          assert.deepEqual(Buffer.from(await r.arrayBuffer()), reference.subarray(off, off + 4096));
        }),
        ...Array.from({ length: 3 }, async () =>
          assert.equal((await json("/api/scan", "POST", {})).scanned, 1),
        ),
        ...Array.from({ length: 10 }, async () => assert.equal((await json("/api/health")).ok, true)),
      ];
      const results = await Promise.allSettled(jobs);
      const errors = results.filter((r) => r.status === "rejected");
      if (errors.length) throw errors[0].reason;
      console.log(encoder, "round", round + 1, "passed in", Math.round(performance.now() - startTime), "ms");
    }
    // Stop a newly created stream before the first segment is ready.
    for (let i = 0; i < 4; i++) await json("/api/hls/" + (await create()).sid, "DELETE");
    await wait(1000);
    const remaining = image
      ? docker("exec", containerId, "ls", "-A", "/tmp/hmp-hls")
      : readdirSync(join(work, "hmp-hls")).join(",");
    assert.equal(remaining, "", "stale HLS directories");
    if (image) {
      assert.equal(docker("exec", containerId, "id", "-u"), "1000");
      assert.match(await (await request("/")).text(), /Nerdflix/i);
      const peak = docker("exec", containerId, "sh", "-c",
        "if test -r /sys/fs/cgroup/memory.peak; then cat /sys/fs/cgroup/memory.peak; fi");
      if (peak) console.log("Container memory peak including cache (MiB)", Math.round(Number(peak) / 1048576));
      await create();
      docker("stop", "-t", "12", containerId);
      assert.equal(docker("inspect", "-f", "{{.State.ExitCode}}", containerId), "0");
      docker("start", containerId);
      base = "http://" + docker("port", containerId, "8080/tcp");
      for (let i = 0; i < 60; i++) {
        if (
          await fetch(base + "/api/health", { signal: AbortSignal.timeout(1500) }).then(
            (r) => r.ok,
            () => false,
          )
        )
          break;
        if (i === 59) throw Error("container did not recover after restart");
        await wait(200);
      }
      assert.equal((await json("/api/media/1")).id, 1);
      assert.equal(docker("exec", containerId, "ls", "-A", "/tmp/hmp-hls"), "", "shutdown left HLS files");
      await play();
      if (process.env.NERDFLIX_TEST_FUSE === "1") {
        docker(
          "exec",
          "-d",
          containerId,
          "rclone",
          "serve",
          "webdav",
          "/media",
          "--addr",
          "127.0.0.1:8099",
          "--user",
          "fixture",
          "--pass",
          admin,
        );
        for (let n = 0; n < 20; n++) {
          const code = docker(
            "exec",
            containerId,
            "sh",
            "-c",
            'curl -so /dev/null -w "%{http_code}" -u "fixture:$ADMIN_TOKEN" http://127.0.0.1:8099/ || true',
          );
          if (code === "200") break;
          if (n === 19) throw Error("test WebDAV did not start");
          await wait(200);
        }
        const mount = await json("/api/remotes", "POST", {
          name: "Fixture",
          type: "webdav",
          url: "http://127.0.0.1:8099",
          user: "fixture",
          pass: admin,
          vendor: "other",
        });
        assert.equal(mount.status, "online");
        assert.equal(
          docker("exec", containerId, "cmp", "/media/Load.2025.mp4", mount.mountPath + "/Load.2025.mp4"),
          "",
        );
        await json("/api/remotes/" + mount.id + "/retry", "POST", {});
        assert.equal(
          docker("exec", containerId, "cmp", "/media/Load.2025.mp4", mount.mountPath + "/Load.2025.mp4"),
          "",
        );
        await json("/api/remotes/" + mount.id, "DELETE");
        assert.deepEqual((await json("/api/remotes")).remotes, []);
        console.log("WebDAV/FUSE mount, byte comparison, remount and removal passed");
      }
    }
    console.log("Playback, scans, ranges, health and session cleanup passed", image || "native");
  }
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, "exit");
    child.kill();
    await stopped;
  }
  if (containerId) docker("rm", "-f", containerId);
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
