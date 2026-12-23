// Exercise a private release process or a disposable Rust container with generated media.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { makePdfFixture } from "./pdf-fixture.mjs";
import { makeLongPgsFixture, subtitlePixel } from "./pgs-fixture.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const rounds = Number(process.env.NERDFLIX_TEST_ROUNDS || 5);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
const work = mkdtempSync(join(tmpdir(), "nerdflix-load-"));
const media = join(work, "media"),
  clip = join(media, "Load.2025.mp4");
const admin = randomUUID(),
  name = "nerdflix-" + randomUUID();
const image = process.env.NERDFLIX_TEST_IMAGE;
const throttledPgs = process.env.NERDFLIX_TEST_THROTTLED_PGS === "1";
const mountTest = process.env.NERDFLIX_TEST_FUSE === "1" || throttledPgs;
if (throttledPgs) assert.ok(image, "the throttled PGS fixture requires a packaged image");
const encoder = process.env.NERDFLIX_TEST_ENCODER || "libx264";
const binary = resolve(
  process.env.NERDFLIX_RUST_BIN ||
    join(root, "server-rust/target/release/nerdflix-server" + (process.platform === "win32" ? ".exe" : "")),
);
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 60000 }).trim();
let child, base, containerId;
const ff = (...args) => execFileSync("ffmpeg", ["-v", "error", ...args], { timeout: 30000 });
async function timedFetch(url, options = {}, ms = 25000) {
  const controller = new AbortController();
  // Keep the process alive through readiness checks on slow emulated containers.
  const timeout = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}
async function start() {
  const env = { ADMIN_TOKEN: admin, HW_ENCODER: encoder === "libx264" ? "off" : encoder };
  if (image) {
    containerId = docker(
      "run",
      "-d",
      "--name",
      name,
      "--publish",
      "127.0.0.1::8080",
      ...(mountTest
        ? ["--device=/dev/fuse", "--cap-add=SYS_ADMIN", "--security-opt=apparmor:unconfined",
           "-e", "RCLONE_LOG_FILE=/tmp/fixture-rclone.log"]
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
      await timedFetch(base + "/api/health", {}, 1000).then(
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
  if (!(Array.isArray(status) ? status.includes(r.status) : r.status === status))
    throw Error(method + " " + path + " " + r.status + " " + (await r.text()).slice(0, 200));
  return r;
}
const json = async (...args) => (await request(...args)).json();
async function playlist(path) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await request(path, "GET", undefined, {}, [200, 503]);
    if (response.status === 200) return response.text();
    assert.equal(response.headers.get("retry-after"), "1");
    assert.equal(response.headers.get("cache-control"), "no-store");
    await response.arrayBuffer();
    await wait(1000);
  }
  throw Error("HLS playlist never became ready: " + path);
}
async function prepareAgentShutdown() {
  const agent = await json("/api/agents", "POST", { name: "Shutdown fixture relay" });
  const idle = await json("/api/agents", "POST", { name: "Shutdown fixture idle" });
  const streaming = await json("/api/agents", "POST", { name: "Shutdown fixture streaming" });
  const poll = ({ token }) => timedFetch(base + "/api/v1/agent/poll", { headers: { authorization: "Bearer " + token } });
  const folders = ({ id }) => timedFetch(base + "/api/agents/" + id + "/folders", { headers: { authorization: "Bearer " + admin } });
  const pendingPoll = poll(idle);
  const relayPoll = poll(agent);
  const streamPoll = poll(streaming);
  const settledPoll = pendingPoll.then(response => response.status, error => error);
  for (let attempt = 0; ; attempt++) {
    const agents = await json("/api/agents");
    if ([agent, idle, streaming].every(candidate => agents.some(item => item.id === candidate.id && item.online))) break;
    assert.ok(attempt < 59, "all fixture agents entered their polls");
    await wait(50);
  }
  const pendingRelay = folders(agent).then(response => response.status, error => error);
  const streamingRelay = folders(streaming).then(response => response.status, error => error);
  assert.equal((await (await relayPoll).json()).path, "/fs/index.json");
  const streamJob = await (await streamPoll).json();
  assert.equal(streamJob.path, "/fs/index.json");
  const uploadBody = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('["fixture')); },
  });
  const uploadAbort = new AbortController();
  const streamingUpload = fetch(base + "/api/v1/agent/jobs/" + streamJob.id, {
    method: "POST", duplex: "half", signal: uploadAbort.signal, body: uploadBody,
    headers: { authorization: "Bearer " + streaming.token, "x-type": "application/json" },
  }).then(response => response.status, error => error);
  await wait(250);
  return { agent, settledPoll, pendingRelay, streamingRelay, streamingUpload, uploadAbort };
}
const create = async () => {
  const s = await json("/api/media/1/playback", "POST", { forceTranscode: true, maxHeight: 360 });
  assert.equal(s.encoder, encoder);
  return s;
};
async function play() {
  const s = await create();
  try {
    const list = await playlist(s.url);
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
  const layout = JSON.parse(readFileSync(join(root, "web/shared/home.json"), "utf8"));
  const asset = await request("/shared/home.json");
  assert.equal(asset.headers.get("cache-control"), "no-cache");
  assert.deepEqual(await asset.json(), layout);
  for (const prefix of ["/api", "/api/v1"]) {
    assert.deepEqual((await json(prefix + "/home")).layout, layout);
  }
  if (process.env.NERDFLIX_TEST_WEB) {
    const { makeZip } = await import("../src/logic/epubfixture.ts");
    const pdfBytes = makePdfFixture();
    writeFileSync(join(media, "Switch PDF.pdf"), pdfBytes);
    const photos = join(media, "Switch Photos"), comics = join(media, "Switch Comics"), games = join(media, "Switch Games");
    mkdirSync(photos);
    mkdirSync(comics);
    mkdirSync(games);
    const red = join(photos, "Red.png"), blue = join(photos, "Blue.png");
    ff("-f", "lavfi", "-i", "color=red:s=112x64", "-frames:v", "1", "-threads", "1", red);
    ff("-f", "lavfi", "-i", "color=blue:s=128x64", "-frames:v", "1", "-threads", "1", blue);
    writeFileSync(join(comics, "Switch Comic.cbz"), makeZip({ "1.png": readFileSync(red), "2.png": readFileSync(blue) }));
    // Original one-bank NES fixture with no graphics or game assets. The program loops at reset.
    const rom = Buffer.alloc(16 + 16 * 1024);
    rom.set([0x4e, 0x45, 0x53, 0x1a, 1]);
    rom.set([0x78, 0x4c, 0x00, 0x80], 16);
    for (const offset of [6, 4, 2]) rom.writeUInt16LE(0x8000, rom.length - offset);
    writeFileSync(join(games, "Switch Game.nes"), rom);
    for (const [name, type, folder] of [["Switch Photos", "photos", photos], ["Switch Comics", "comics", comics], ["Switch Games", "games", games]]) {
      const { id } = await json("/api/categories", "POST", { name, type });
      await json("/api/libraries", "POST", { name, path: image ? "/media/" + name : folder, categoryId: id });
    }
    await json("/api/scan", "POST", {});
    const podcastAudio = join(work, "episode.mp3");
    ff("-f", "lavfi", "-i", "sine=frequency=520", "-t", "65", "-c:a", "libmp3lame", podcastAudio);
    const { pdfReaderCheck, webCheck } = await import("./rust-web.mjs");
    await webCheck(base, admin, readFileSync(podcastAudio));
    const pdf = (await json("/api/books")).find(book => book.format === "pdf");
    assert.ok(pdf, "the scanned browser fixture must include the PDF");
    const { file } = await json("/api/books/" + pdf.id);
    await pdfReaderCheck(base, admin, pdf.id, file, pdfBytes);
    console.log("Browser renewed a rejected PDF link using the running server's web assets");
  }
  if (process.env.NERDFLIX_TEST_WEB !== "only") {
    const sessions = [];
    try {
      for (let index = 0; index < 3; index++) sessions.push(await create());
      // Refresh the first session after all three have been allocated.
      assert.match(await playlist(sessions[0].url), /#EXTINF/);
      const head = await request(sessions[1].url, "HEAD");
      assert.equal(head.headers.get("content-type"), "application/vnd.apple.mpegurl");
      assert.ok(Number(head.headers.get("content-length")) > 0);
      assert.equal((await head.arrayBuffer()).byteLength, 0);
      sessions.push(await create());
      await (await request(sessions[1].url, "GET", undefined, {}, 404)).arrayBuffer();
      for (const session of [sessions[0], ...sessions.slice(2)]) {
        assert.match(await playlist(session.url), /#EXTINF/);
      }
      console.log("HLS session limit refreshed on GET and evicted the older HEAD-probed playlist");
    } finally {
      for (const session of sessions) await json("/api/hls/" + session.sid, "DELETE");
    }
    const direct = await json("/api/media/1/playback", "POST", {});
    assert.equal(direct.mode, "direct");
    for (const method of ["GET", "HEAD"]) {
      const response = await request(direct.url, method, undefined, { Range: "bytes=-4096" }, 206);
      assert.equal(response.headers.get("content-length"), "4096");
      assert.equal(response.headers.get("content-range"), "bytes " + (reference.length - 4096) + "-" + (reference.length - 1) + "/" + reference.length);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), method === "HEAD" ? Buffer.alloc(0) : reference.subarray(-4096));
    }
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
      const shutdown = await prepareAgentShutdown();
      const stopping = performance.now();
      try {
        docker("stop", "-t", "12", containerId);
        assert.equal(docker("inspect", "-f", "{{.State.ExitCode}}", containerId), "0",
          "the server must stop without Docker killing it while agent requests are active");
        assert.equal(await shutdown.settledPoll, 204, "shutdown ends the idle poll without a job");
        assert.equal(await shutdown.pendingRelay, 502, "shutdown releases a relay waiting for its agent");
        assert.equal(await shutdown.streamingRelay, 502, "shutdown cancels an incomplete agent reply");
        assert.equal(await shutdown.streamingUpload, 502, "the agent is told its upload was interrupted");
        console.log("Server stopped cleanly with active agent connections in", Math.round(performance.now() - stopping), "ms");
      } finally {
        shutdown.uploadAbort.abort();
      }
      docker("start", containerId);
      base = "http://" + docker("port", containerId, "8080/tcp");
      for (let i = 0; i < 60; i++) {
        if (
          await timedFetch(base + "/api/health", {}, 1500).then(
            (r) => r.ok,
            () => false,
          )
        )
          break;
        if (i === 59) throw Error("container did not recover after restart");
        await wait(200);
      }
      assert.equal((await json("/api/media/1")).id, 1);
      const resumedPoll = timedFetch(base + "/api/agent/poll", { headers: { authorization: "Bearer " + shutdown.agent.token } });
      for (let attempt = 0; ; attempt++) {
        if ((await json("/api/agents")).some(item => item.id === shutdown.agent.id && item.online)) break;
        assert.ok(attempt < 59, "the saved agent credential reconnected");
        await wait(50);
      }
      const resumedFolders = json("/api/agents/" + shutdown.agent.id + "/folders");
      const resumedJob = await (await resumedPoll).json();
      assert.equal(resumedJob.path, "/fs/index.json");
      const answer = await timedFetch(base + "/api/agent/jobs/" + resumedJob.id, {
        method: "POST", body: '["fixture"]',
        headers: { authorization: "Bearer " + shutdown.agent.token, "x-type": "application/json" },
      });
      assert.equal(answer.status, 200);
      assert.deepEqual(await resumedFolders, { folders: ["fixture"] });
      console.log("Agent shutdown released an idle poll, a pending job, and a partial reply, then reconnected after restart");
      assert.equal(docker("exec", containerId, "ls", "-A", "/tmp/hmp-hls"), "", "shutdown left HLS files");
      await play();
      if (mountTest) {
        const providerRoot = docker("exec", containerId, "mktemp", "-d");
        docker("exec", containerId, "sh", "-ec", [
          'cp /media/Load.2025.mp4 "$1/Mounted.Fixture.2025.mp4"',
          'cp /media/Load.2025.mp4 "$1/cold.fixture"',
        ].join("\n"), "fixture", providerRoot);
        const longTitle = "Mounted Long PGS";
        let seekAt;
        if (throttledPgs) {
          const source = join(work, "Mounted.Long.PGS.2026.mkv");
          seekAt = makeLongPgsFixture(work, source);
          docker("cp", source, containerId + ":" + providerRoot + "/Mounted.Long.PGS.2026.mkv");
          if (process.env.NERDFLIX_TEST_WEB) {
            docker("exec", containerId, "cp", providerRoot + "/Mounted.Long.PGS.2026.mkv",
              providerRoot + "/Mounted.Player.PGS.2026.mkv");
          }
        }
        docker("exec", "-d", containerId, "sh", "-ec",
          'echo "$$" > "$1/server.pid"; root=$1; shift; exec rclone serve webdav "$root" --addr 127.0.0.1:8099 --user fixture --pass "$ADMIN_TOKEN" "$@"',
          "fixture", providerRoot, ...(throttledPgs ? ["--bwlimit", "8M"] : []));
        const signalProvider = (signal) => docker("exec", containerId, "sh", "-ec",
          'pid=$(cat "$1/server.pid"); test "$(cat "/proc/$pid/comm")" = rclone; kill "-$2" "$pid"',
          "fixture", providerRoot, signal);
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
        if (throttledPgs) {
          const seconds = Number(docker("exec", containerId, "sh", "-ec",
            'curl -fsS --range 0-33554431 -o /dev/null -w "%{time_total}" -u "fixture:$ADMIN_TOKEN" http://127.0.0.1:8099/Mounted.Long.PGS.2026.mkv'));
          assert.ok(seconds >= 3, "the provider throttled the 32 MiB range");
          console.log("8 MiB/s WebDAV provider delivered a 32 MiB range in " + seconds.toFixed(2) + " s.");
        }
        const mount = await json("/api/remotes", "POST", {
          name: "Fixture",
          type: "webdav",
          url: "http://127.0.0.1:8099",
          user: "fixture",
          pass: admin,
          vendor: "other",
          library: true,
        }).catch(error => {
          const log = docker("exec", containerId, "sh", "-c", "tail -n 10 /tmp/fixture-rclone.log || true");
          console.error(log.replaceAll(admin, "[redacted]"));
          throw error;
        });
        assert.equal(mount.status, "online");
        assert.ok(mount.library?.id);
        await json("/api/scan", "POST");
        const mounted = (await json("/api/home")).movies.find(({ title }) => title === "Mounted Fixture");
        assert.ok(mounted, "the remote library indexed the generated movie");
        assert.equal(
          docker("exec", containerId, "cmp", "/media/Load.2025.mp4", mount.mountPath + "/Mounted.Fixture.2025.mp4"),
          "",
        );
        // Read an uncached file while its disposable provider is paused. Other playback and catalog reads must continue.
        const cold = mount.mountPath + "/cold.fixture";
        docker("exec", containerId, "test", "-f", cold);
        signalProvider("STOP");
        let blocked, readDone;
        try {
          blocked = spawn("docker", ["exec", containerId, "sh", "-ec",
            'echo reading; exec cmp "$1" "$2"', "fixture", providerRoot + "/cold.fixture", cold],
            { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
          readDone = once(blocked, "exit");
          const reading = await Promise.race([
            once(blocked.stdout, "data").then(([output]) => output.toString().trim()),
            readDone.then(() => null),
            wait(5000, null, { ref: false }),
          ]);
          assert.equal(reading, "reading", "fixture began a cold FUSE read");
          await wait(350);
          assert.equal(blocked.exitCode, null, "the cold read is blocked while the provider is paused");
          const [health, entry] = await Promise.all([
            json("/api/health"),
            json("/api/media/" + mounted.id),
            json("/api/scan", "POST"),
            play(),
          ]);
          assert.equal(health.ok, true);
          assert.equal(entry.id, mounted.id);
          assert.ok((await json("/api/home")).movies.some(({ id }) => id === mounted.id),
            "the concurrent scan preserved the remote item");
          assert.equal(blocked.exitCode, null, "local playback and scanning completed during the stall");
        } finally {
          signalProvider("CONT");
          if (readDone) {
            const outcome = await Promise.race([readDone, wait(20_000, null, { ref: false })]);
            if (outcome === null) blocked.kill();
            assert.deepEqual(outcome, [0, null], "the pending remote read resumed and matched the source bytes");
          }
        }
        if (throttledPgs) {
          const item = (await json("/api/search?q=Mounted%20Long%20PGS")).items.find(({ title }) => title === longTitle);
          assert.ok(item, "the mounted long file was indexed");
          const start = burn => json("/api/v1/media/" + item.id + "/playback", "POST", {
            forceTranscode: true, start: seekAt, ...(burn ? { burnSub: 2 } : {}),
          });

          const session = await start(true);
          const abort = new AbortController();
          const close = () => json("/api/hls/" + session.sid, "DELETE");
          signalProvider("STOP");
          try {
            let haveResponse = false;
            let haveHead = false;
            const waiting = fetch(base + session.url, { signal: abort.signal }).then(response => {
              haveResponse = true;
              return response;
            }, error => error);
            const waitingHead = fetch(base + session.url, { method: "HEAD", signal: abort.signal }).then(response => {
              haveHead = true;
              return response;
            }, error => error);
            await wait(250);
            assert.equal(haveResponse, false, "the stalled PGS playlist was still pending");
            assert.equal(haveHead, false, "HEAD was waiting for the same first PGS segment");
            await play();
            assert.equal(haveResponse, false, "local playback finished during the stall");
            assert.equal(haveHead, false, "the HEAD remained pending during local playback");
            const cancelling = performance.now();
            await close();
            const stopped = await Promise.race([Promise.all([waiting, waitingHead]), wait(3500, null, { ref: false })]);
            assert.ok(stopped, "both in-flight playlist requests must finish after explicit cancellation");
            for (const result of stopped) {
              assert.ok(result instanceof Response);
              assert.equal(result.status, 404);
            }
            await stopped[0].arrayBuffer();
            assert.equal((await stopped[1].arrayBuffer()).byteLength, 0, "the cancelled HEAD remained bodyless");
            console.log("Cancelling the stalled PGS playlist completed in " + Math.round(performance.now() - cancelling) + " ms.");
          } finally {
            abort.abort();
            signalProvider("CONT");
            await close();
          }
          await request(session.url, "GET", undefined, {}, 404);
          assert.equal(docker("exec", containerId, "ls", "-A", "/tmp/hmp-hls"), "", "cancelled playback left files");


          for (const burn of [false, true]) {
            const since = performance.now();
            const playback = await start(burn);
            assert.equal(playback.plan.reasons.includes("burn-in subtitles"), burn);
            try {
              let playlist = await timedFetch(base + playback.url);
              const initialStatus = playlist.status;
              if (initialStatus === 503) {
                assert.equal(playlist.headers.get("retry-after"), "1");
                await playlist.arrayBuffer();
                playlist = await timedFetch(base + playback.url);
              }
              assert.equal(playlist.status, 200);
              const segment = (await playlist.text()).split(/\r?\n/).find(name => /^seg\d+\.ts$/.test(name));
              assert.ok(segment);
              const response = await request("/api/hls/" + playback.sid + "/" + segment);
              const bytes = Buffer.from(await response.arrayBuffer());
              const elapsed = Math.round(performance.now() - since);
              const first = subtitlePixel(bytes, "0.5");
              // The third second is in a later, shorter segment.
              let after = subtitlePixel(bytes, "3");
              for (let next = Number(segment.match(/\d+/)[0]) + 1, joined = bytes; after.length === 0 && next < 100000 && joined.length < 64 << 20; next++) {
                const more = await request("/api/hls/" + playback.sid + "/" + segment.replace(/\d+/, digits => String(next).padStart(digits.length, "0")));
                joined = Buffer.concat([joined, Buffer.from(await more.arrayBuffer())]);
                after = subtitlePixel(joined, "3");
              }
              assert.equal(first.length, 3);
              assert.equal(after.length, 3);
              assert.ok(burn ? [...first].every(channel => channel > 220) : first[2] > 220 && first[0] < 30);
              assert.ok(after[2] > 220 && after[0] < 30);
              console.log("8 MiB/s WebDAV " + (burn ? "PGS burn-in" : "plain seek") + ": first playlist " +
                initialStatus + ", first segment " + elapsed + " ms");
            } finally {
              await json("/api/hls/" + playback.sid, "DELETE");
            }
          }
          if (process.env.NERDFLIX_TEST_WEB) {
            const movie = (await json("/api/search?q=Mounted%20Player%20PGS")).items.find(({ title }) => title === "Mounted Player PGS");
            assert.ok(movie);
            await json("/api/media/" + movie.id + "/progress", "PUT", { pos: seekAt, duration: 6000 });
            const { webPgsRetryCheck } = await import("./rust-web.mjs");
            await webPgsRetryCheck(base, admin, movie.id);
          }
        }
        await json("/api/remotes/" + mount.id + "/retry", "POST", {});
        const deleteFromReadOnly = await json(
          "/api/v1/media/" + mounted.id, "DELETE", undefined, {}, 409,
        );
        assert.match(deleteFromReadOnly.error, /could not delete the file/i);
        assert.equal((await json("/api/media/" + mounted.id)).id, mounted.id,
          "a failed delete on read-only storage keeps its catalog row");
        assert.equal(
          docker("exec", containerId, "cmp", "/media/Load.2025.mp4", mount.mountPath + "/Mounted.Fixture.2025.mp4"),
          "",
        );
        await json("/api/remotes/" + mount.id, "DELETE");
        assert.deepEqual((await json("/api/remotes")).remotes, []);
        const libraries = await json("/api/libraries");
        assert.ok(!libraries.some(({ id }) => id === mount.library.id), "removing the remote unregisters its library");
        const movies = (await json("/api/home")).movies;
        assert.ok(movies.some(({ id }) => id === 1), "removing the remote leaves local media available");
        assert.ok(!movies.some(({ id }) => id === mounted.id), "the removed remote no longer appears in Home");
        console.log("WebDAV/FUSE mount, concurrent playback during a stalled read, byte comparison after recovery, remount and removal passed");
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
