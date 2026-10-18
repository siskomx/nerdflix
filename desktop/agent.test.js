const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
const { startAgent, transcodeArgs, discoverHdhr } = require("./agent");

const listen = (h) => new Promise((r) => { const s = http.createServer(h).listen(0, "127.0.0.1", () => r(s)); });
const url = (s) => "http://127.0.0.1:" + s.address().port;

test("transcodeArgs: reads the tuner, writes a small H.264/AAC transport stream to stdout", () => {
  const a = transcodeArgs("http://10.0.0.5:5004/auto/v7.1", { kbps: 2500 });
  assert.equal(a[a.indexOf("-i") + 1], "http://10.0.0.5:5004/auto/v7.1");
  assert.equal(a[a.indexOf("-b:v") + 1], "2500k");
  assert.equal(a.at(-1), "pipe:1");
  assert.ok(!transcodeArgs("u", { encoder: "h264_nvenc" }).includes("-tune"));
});

test("discoverHdhr keeps devices with a plain LAN ip", async () => {
  const f = async () => ({ json: async () => [{ DeviceID: "A1", LocalIP: "192.168.1.50" }, { DeviceID: "B", LocalIP: "evil.example" }, null] });
  assert.deepEqual(await discoverHdhr(f), [{ id: "A1", base: "http://192.168.1.50" }]);
});

test("agent: polls, answers lineup from the device, streams a transcode, refuses other paths", async () => {
  const hdhr = await listen((req, res) => { res.setHeader("content-type", "application/json"); res.end(req.url === "/lineup.json" ? '[{"GuideNumber":"7.1"}]' : "{}"); });
  const jobs = [{ id: "j1", path: "/hdhr/lineup.json" }, { id: "j2", path: "/hdhr/auto/v7.1" }, { id: "j3", path: "/hdhr/etc/passwd" }];
  const pushed = {};
  const server = await listen(async (req, res) => {
    if (req.url === "/api/agent/poll") {
      assert.equal(req.headers.authorization, "Bearer KEY");
      const j = jobs.shift();
      if (!j) return setTimeout(() => res.writeHead(204).end(), 50);
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(j));
    }
    const id = req.url.split("/").pop(); let body = ""; for await (const c of req) body += c;
    pushed[id] = { status: req.headers["x-status"], body };
    res.end("{}");
  });
  const spawned = [];
  const spawnFn = (bin, args) => { const proc = Object.assign(new EventEmitter(), { stdout: Readable.from(["TS1", "TS2"]), args, kill() { this.killed = true; } }); spawned.push(proc); return proc; };
  const a = startAgent({ server: url(server), token: "KEY", hdhr: url(hdhr), spawnFn });
  for (let i = 0; i < 100 && Object.keys(pushed).length < 3; i++) await new Promise((r) => setTimeout(r, 30));
  a.stop();
  assert.deepEqual(pushed.j1, { status: "200", body: '[{"GuideNumber":"7.1"}]' });
  assert.deepEqual(pushed.j2, { status: "200", body: "TS1TS2" });
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.includes("http://127.0.0.1:5004/auto/v7.1"));
  assert.ok(spawned[0].killed); // transcoder is stopped once the stream is over
  assert.equal(pushed.j3.status, "404");
  server.close(); hdhr.close();
});

test("agent: a wrong key is reported and not retried hot", async () => {
  let polls = 0;
  const server = await listen((req, res) => { polls++; res.writeHead(401).end(); });
  const ev = [];
  const a = startAgent({ server: url(server), token: "bad", hdhr: "http://1.2.3.4", onEvent: (e) => ev.push(e) });
  await new Promise((r) => setTimeout(r, 400));
  a.stop(); server.close();
  assert.match(ev[0].error, /sharing key/);
  assert.equal(polls, 1);
});

test("serveFolder: index, ranges, HEAD; refuses escapes, dotfiles and unknown folders", async () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { serveFolder } = require("./agent");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmp-")), outside = fs.mkdtempSync(path.join(os.tmpdir(), "hmp-out-"));
  fs.mkdirSync(path.join(dir, "Movies")); fs.writeFileSync(path.join(dir, "Movies", "a b.mp4"), "0123456789"); fs.writeFileSync(path.join(dir, ".secret"), "x");
  fs.writeFileSync(path.join(outside, "pw.txt"), "nope");
  try { fs.symlinkSync(outside, path.join(dir, "link"), "junction"); } catch { /* no symlink rights: skip that check */ }
  const folders = [{ name: "Family", dir }];
  const read = async (r) => { let t = ""; for await (const c of r.body) t += c; return t; };
  assert.equal(await read(await serveFolder(folders, "/fs/index.json")), '["Family"]');
  const idx = await serveFolder(folders, "/fs/Family/Movies/");
  assert.match(await read(idx), /href="a%20b\.mp4"/);
  const part = await serveFolder(folders, "/fs/Family/Movies/a%20b.mp4", { range: "bytes=2-4" });
  assert.deepEqual([part.status, part.meta.range, await read(part)], [206, "bytes 2-4/10", "234"]);
  const tail = await serveFolder(folders, "/fs/Family/Movies/a%20b.mp4", { range: "bytes=-3" });
  assert.equal(await read(tail), "789");
  const head = await serveFolder(folders, "/fs/Family/Movies/a%20b.mp4", { method: "HEAD" });
  assert.deepEqual([head.status, head.meta.length, await read(head)], [200, 10, ""]);
  for (const bad of ["/fs/Nope/", "/fs/Family/.secret", "/fs/Family/..%2F", "/fs/Family/link/pw.txt", "/fs/Family/Movies/%00"]) assert.equal((await serveFolder(folders, bad)).status, 404, bad);
});

test("agent: when the main address is unreachable it moves to the next one and answers jobs there", async () => {
  const dead = await listen((q, r) => r.end()); const deadUrl = url(dead); dead.close(); // nothing listens here any more
  const pushed = {}; const jobs = [{ id: "j1", path: "/nope" }]; let switched = "";
  const live = await listen(async (req, res) => {
    if (req.url === "/api/health") return res.end(JSON.stringify({ ok: true }));
    if (req.url === "/api/agent/poll") { const j = jobs.shift(); return j ? res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(j)) : setTimeout(() => res.writeHead(204).end(), 50); }
    let body = ""; for await (const c of req) body += c;
    pushed[req.url.split("/").pop()] = req.headers["x-status"]; res.end("{}");
  });
  const liveUrl = url(live);
  const a = startAgent({ server: deadUrl, alt: [liveUrl], onSwitch: (u) => { switched = u; }, token: "KEY", hdhr: "http://1.2.3.4" });
  for (let i = 0; i < 100 && !pushed.j1; i++) await new Promise((r) => setTimeout(r, 30));
  a.stop(); live.close();
  assert.equal(switched, liveUrl);
  assert.equal(pushed.j1, "404");
});
