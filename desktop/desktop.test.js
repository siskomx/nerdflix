const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { mkdtempSync, writeFileSync, mkdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { uploadFile, scan } = require("./uploader");
const { checkTools } = require("./tools");

test("uploadFile streams the body with auth, name and progress; surfaces server errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hmp-d-")), f = join(dir, "A Movie (2020).mkv");
  writeFileSync(f, Buffer.alloc(300_000, 7));
  let got = { n: 0 };
  const srv = http.createServer((q, r) => {
    got = { url: q.url, auth: q.headers.authorization, type: q.headers["content-type"], n: 0 };
    q.on("data", (c) => (got.n += c.length)).on("end", () => { r.statusCode = got.auth === "Bearer good" ? 200 : 403; r.end(JSON.stringify(r.statusCode === 200 ? { ok: true } : { error: "admin only" })); });
  }).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const seen = [];
    await uploadFile(base, "good", 3, f, (s, t) => seen.push([s, t]));
    assert.equal(got.url, "/api/upload?library=3&name=A%20Movie%20(2020).mkv");
    assert.equal(got.n, 300_000);
    assert.equal(got.type, "application/octet-stream");
    assert.deepEqual(seen.at(-1), [300_000, 300_000]);
    await assert.rejects(uploadFile(base, "bad", 3, f), /admin only/);
    await scan(base, "good");
  } finally { srv.close(); }
});

test("checkTools finds an exe on PATH and reports the rest as missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "hmp-t-")); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "mpv.exe"), "");
  const t = checkTools({ PATH: dir });
  assert.equal(t.mpv.found, join(dir, "mpv.exe"));
  assert.equal(t.makemkv.found, null);
  assert.equal(t.makemkv.winget, "GuinpinSoft.MakeMKV");
});

const discs = require("./discs");

test("classify recognises DVD, Blu-ray, audio CD, data and empty discs", () => {
  assert.equal(discs.classify(["VIDEO_TS", "AUDIO_TS"]), "dvd");
  assert.equal(discs.classify(["BDMV", "CERTIFICATE"]), "bluray");
  assert.equal(discs.classify(["Track01.cda", "Track02.cda"]), "audio");
  assert.equal(discs.classify(["holiday.jpg"]), "data");
  assert.equal(discs.classify([]), "empty");
});

test("mpvArgs uses dvdnav (menus) / bd with the device, and refuses other discs", () => {
  assert.deepEqual(discs.mpvArgs("dvd", "D:"), ["--dvd-device=D:\\", "dvdnav://"]);
  assert.deepEqual(discs.mpvArgs("bluray", "E:\\"), ["--bluray-device=E:\\", "bd://"]);
  assert.deepEqual(discs.mpvArgs("dvd", "C:\rips\movie.iso"), ["--dvd-device=C:\rips\movie.iso", "dvdnav://"]);
  assert.throws(() => discs.mpvArgs("audio", "D:"), /cannot play/);
});

test("play launches mpv with those arguments", () => {
  let call;
  discs.play("mpv.exe", "dvd", "D:", (cmd, args) => { call = [cmd, args]; return {}; });
  assert.equal(call[0], "mpv.exe");
  assert.ok(call[1].includes("dvdnav://") && call[1].includes("--dvd-device=D:\\"));
});

test("watch reports a disc going in and out, and stays quiet for an empty drive", () => {
  const events = []; let disc = null;
  const read = () => { if (!disc) throw new Error("no media"); return disc; };
  const stop = discs.watch(["D:"], (e) => events.push(e), 5, read);
  assert.deepEqual(events, []); // starts empty: nothing to say
  return new Promise((done) => {
    setTimeout(() => { disc = ["VIDEO_TS"]; }, 20);
    setTimeout(() => { disc = null; }, 80);
    setTimeout(() => { stop(); assert.deepEqual(events, [{ drive: "D:", type: "dvd" }, { drive: "D:", type: null }]); done(); }, 160);
  });
});

const { EventEmitter } = require("node:events");
const { ripCd, parseProgress, uploadName } = require("./ripper");

// A stand-in for the cyanrip process: `script(args, cwd)` runs when "started" and returns [exitCode, output].
const fakeSpawn = (script) => (exe, args, opts) => {
  const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
  setImmediate(() => { const [code, out] = script(args, opts.cwd); c.stdout.emit("data", out); c.emit("close", code); });
  return c;
};
const album = (stage, name, n) => { const d = join(stage, name); mkdirSync(d); for (let i = 1; i <= n; i++) writeFileSync(join(d, `0${i} - Song ${i}.flac`), "x"); };

test("parseProgress reads track and percent from cyanrip lines", () => {
  assert.deepEqual(parseProgress("Ripping track 3, progress - 45%"), { percent: 45, track: 3 });
  assert.deepEqual(parseProgress("Done"), { percent: undefined, track: undefined });
});

test("ripCd returns the album folder and its FLAC files", async () => {
  const stage = mkdtempSync(join(tmpdir(), "hmp-r-")), lines = [];
  const got = await ripCd({ exe: "cyanrip", drive: "D:", stage, onLine: (l) => lines.push(l), spawnFn: fakeSpawn((args, cwd) => { album(cwd, "Artist - Album [FLAC]", 3); assert.ok(args.includes("D:") && args.includes("flac") && args.includes("-R")); return [0, "Ripping track 1, 50%\rRipping track 1, 100%\n"]; }) });
  assert.equal(got.album, "Artist - Album [FLAC]");
  assert.equal(got.files.length, 3);
  assert.ok(lines.some((l) => l.includes("100%")));
});

test("ripCd retries with generic names when MusicBrainz has no match, and explains a missing disc", async () => {
  const stage = mkdtempSync(join(tmpdir(), "hmp-r-")); let calls = 0;
  const got = await ripCd({ exe: "cyanrip", drive: "D:", stage, spawnFn: fakeSpawn((args, cwd) => { calls++; if (args.includes("-R")) return [1, "No MusicBrainz metadata found\n"]; assert.ok(args.includes("-N")); album(cwd, "Unknown Album", 2); return [0, ""]; }) });
  assert.equal(calls, 2); assert.equal(got.files.length, 2);
  await assert.rejects(ripCd({ exe: "cyanrip", drive: "D:", stage: mkdtempSync(join(tmpdir(), "hmp-r-")), spawnFn: fakeSpawn(() => [1, "++ WARN: could not read TOC\n"]) }), /No audio disc could be read/);
});

test("uploadName keeps tracks from different albums apart", () => {
  assert.equal(uploadName("Artist - Album", "C:/x/01 - Intro.flac"), "Artist - Album - 01 - Intro.flac");
  assert.equal(uploadName("A/B: C", "/t/02 - X.flac"), "A_B_ C - 02 - X.flac");
});

const updater = require("./updater");
test("updater offers only a newer version and survives a missing/down server", async () => {
  assert.ok(updater.newer("0.2.0", "0.1.9") && updater.newer("1.0.0", "0.9.9") && !updater.newer("0.1.0", "0.1.0") && !updater.newer("0.1.0", "0.1.1"));
  const ok = (j) => async (u, o) => { assert.equal(o.headers.authorization, "Bearer t"); return { ok: true, json: async () => j }; };
  assert.deepEqual(await updater.check("http://x", "t", "0.1.0", ok({ version: "0.2.0", sha256: "ab" })), { version: "0.2.0", sha256: "ab" });
  assert.equal(await updater.check("http://x", "t", "0.2.0", ok({ version: "0.2.0", sha256: "ab" })), null);
  assert.equal(await updater.check("http://x", "t", "0.1.0", ok({ version: "0.2.0" })), null); // no checksum: not offered
  await assert.rejects(updater.download("http://nas.lan:8090", "t", "x", "ab"), /https/);
  const body = new Response("installer").body, f = async () => ({ ok: true, body }), d = join(mkdtempSync(join(tmpdir(), "hmp-u-")), "s.exe");
  await assert.rejects(updater.download("https://x", "t", d, "00", f), /checksum/);
  assert.equal(await updater.check("http://x", "t", "0.1.0", async () => ({ ok: false })), null);
  assert.equal(await updater.check("http://x", "t", "0.1.0", async () => { throw new Error("down"); }), null);
});

const videorip = require("./videorip");
test("videorip: robot lines parse, titles are listed, picked titles rip in order, names fit the scanner", async () => {
  assert.deepEqual(videorip.fields('DRV:0,2,999,12,"BD-ROM","MY_DISC","D:"')[1], ["0", "2", "999", "12", "BD-ROM", "MY_DISC", "D:"]);
  assert.equal(videorip.parseProgress("PRGV:10,50,100"), 50);
  assert.equal(videorip.prettyName("THE_MOVIE_2020"), "The Movie 2020");
  const stage = mkdtempSync(join(tmpdir(), "hmp-v-")); const calls = [];
  const sp = fakeSpawn((args, cwd) => {
    if (args.includes("info")) return [0, ['DRV:0,256,999,0,"","",""', 'DRV:1,2,999,12,"BD-ROM","MY_DISC","E:"', 'DRV:2,2,999,12,"DVD","SHOW_S1D1","D:"', 'TINFO:0,9,0,"0:42:10"', 'TINFO:0,11,0,"3000000000"',
      'TINFO:1,9,0,"0:00:30"', 'TINFO:2,9,0,"0:41:00"', 'TINFO:2,11,0,"2900000000"'].join("\n") + "\n"];
    calls.push(args); writeFileSync(join(cwd, `t${args.at(-2)}.mkv`), "x"); return [0, "PRGV:1,50,100\n"];
  });
  const d = await videorip.scanDisc("makemkvcon64", [], "D:", sp);
  assert.equal(d.index, 2); assert.equal(d.name, "Show S1d1");
  assert.deepEqual(d.titles, [{ id: 0, secs: 2530, bytes: 3e9 }, { id: 1, secs: 30, bytes: 0 }, { id: 2, secs: 2460, bytes: 2.9e9 }]);
  const got = await videorip.ripTitles({ exe: "m", index: 2, ids: [0, 2], stage, spawnFn: sp });
  assert.equal(got.length, 2); assert.deepEqual(calls.map((c) => c.at(-2)), ["0", "2"]);
  assert.deepEqual(videorip.uploadNames("Show", 2, 1, 5), ["Show - S01E05.mkv", "Show - S01E06.mkv"]);
  assert.deepEqual(videorip.uploadNames("Movie", 1), ["Movie.mkv"]);
  await assert.rejects(videorip.scanDisc("m", [], "Z:", sp), /could not read a disc/);
  await assert.rejects(videorip.scanDisc("m", [], "D:", fakeSpawn(() => [1, 'MSG:5021,0,1,"Evaluation period has expired","x"\n'])), /Evaluation period/);
});

const { discover, prefixes } = require("./discover");
test("discover finds only addresses that answer {ok:true} on /api/health; prefixes keeps private LAN ranges", async () => {
  assert.deepEqual(prefixes({ eth: [{ family: "IPv4", address: "192.168.1.5", internal: false }, { family: "IPv4", address: "127.0.0.1", internal: true }, { family: "IPv4", address: "8.8.8.8", internal: false }] }), ["192.168.1"]);
  const f = async (u) => { if (u === "http://192.168.1.20:8090/api/health") return { ok: true, json: async () => ({ ok: true }) }; if (u === "http://192.168.1.9:8080/api/health") return { ok: true, json: async () => ({ other: 1 }) }; throw new Error("no"); };
  assert.deepEqual(await discover({ f, pre: ["192.168.1"], browse: async () => [] }), ["http://192.168.1.20:8090"]);
});

test("DNS-SD verifies private endpoints and respects advertised ports", async () => {
  const browse = async () => [
    { addresses: ["192.168.1.7", "192.168.1.7", "8.8.8.8", "127.0.0.1"], port: 8173 },
    { addresses: ["192.168.1.8"], port: 70000 },
  ];
  const calls = [];
  const f = async (url) => { calls.push(url); return { ok: true, json: async () => ({ ok: true }) }; };
  assert.deepEqual(await discover({ browse, f, pre: ["192.168.1"] }), ["http://192.168.1.7:8173"]);
  assert.deepEqual(calls, ["http://192.168.1.7:8173/api/health"]);
});
