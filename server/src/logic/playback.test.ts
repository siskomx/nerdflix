import test from "node:test";
import assert from "node:assert/strict";
import { decidePlayback, CAST_CAPS, containerOfExt, type Caps } from "./playback.js";
import type { ProbeInfo } from "./probe.js";
import { buildHlsArgs, buildLiveArgs, videoArgs } from "../hls.js";
import { pickLanAddress } from "./net.js";

const WEB: Caps = { containers: ["mp4", "webm"], video: ["h264", "vp9"], audio: ["aac", "mp3", "opus"] };
const info = (o: Partial<ProbeInfo> = {}): ProbeInfo => ({
  vcodec: "h264", acodec: "aac", height: 1080, width: 1920,
  audio: [{ index: 1, codec: "aac", default: true }, { index: 2, codec: "aac" }], subs: [], chapters: [], tags: {}, ...o,
});
type Hls = Extract<ReturnType<typeof decidePlayback>, { mode: "hls" }>;
const hls = (p: ReturnType<typeof decidePlayback>) => { assert.equal(p.mode, "hls"); return p as Hls; };

test("containerOfExt", () => {
  assert.equal(containerOfExt(".MKV"), "mkv");
  assert.equal(containerOfExt("m4v"), "mp4");
  assert.equal(containerOfExt(".weird"), ".weird".slice(0));
});

test("direct play when container, video, audio and track are all fine", () => {
  assert.deepEqual(decidePlayback(info(), ".mp4", WEB), { mode: "direct" });
});

test("remux (copy) when only the container is unsupported", () => {
  const p = hls(decidePlayback(info(), ".mkv", WEB));
  assert.deepEqual([p.video, p.audio], ["copy", "copy"]);
  assert.ok(p.reasons[0].includes("container"));
});

test("transcode video and audio the client cannot decode", () => {
  const p = hls(decidePlayback(info({ vcodec: "hevc", acodec: "eac3", audio: [{ index: 1, codec: "eac3", default: true }] }), ".mkv", WEB));
  assert.deepEqual([p.video, p.audio], ["h264", "aac"]);
  assert.equal(p.bitrateK, 8000);
});

test("hevc the client CAN decode is remuxed, not re-encoded", () => {
  const p = hls(decidePlayback(info({ vcodec: "hevc" }), ".mkv", { ...WEB, video: ["h264", "hevc"] }));
  assert.equal(p.video, "copy");
});

test("vp9 cannot ride in MPEG-TS, so it is re-encoded even if supported", () => {
  assert.equal(hls(decidePlayback(info({ vcodec: "vp9" }), ".webm", WEB, { forceTranscode: true })).video, "h264");
  assert.equal(hls(decidePlayback(info({ vcodec: "vp9" }), ".mkv", WEB)).video, "h264");
});

test("non-default audio track forces HLS with that track", () => {
  const p = hls(decidePlayback(info(), ".mp4", WEB, { audioIndex: 2 }));
  assert.equal(p.audioIndex, 2);
  assert.equal(p.video, "copy");
  assert.ok(p.reasons.includes("non-default audio track"));
  assert.deepEqual(decidePlayback(info(), ".mp4", WEB, { audioIndex: 1 }), { mode: "direct" }); // default chosen explicitly
});

test("quality cap shrinks tall video only", () => {
  const p = hls(decidePlayback(info(), ".mp4", WEB, { maxHeight: 720 }));
  assert.deepEqual([p.video, p.height, p.bitrateK], ["h264", 720, 4000]);
  assert.deepEqual(decidePlayback(info({ height: 480 }), ".mp4", WEB, { maxHeight: 720 }), { mode: "direct" });
});

test("cast always goes through HLS; h264/aac is copied", () => {
  const p = hls(decidePlayback(info(), ".mp4", CAST_CAPS));
  assert.deepEqual([p.video, p.audio], ["copy", "copy"]);
  const q = hls(decidePlayback(info({ vcodec: "hevc", acodec: "ac3", audio: [{ index: 1, codec: "ac3", default: true }] }), ".mkv", CAST_CAPS, { maxHeight: 1080 }));
  assert.deepEqual([q.video, q.audio], ["h264", "aac"]);
});

test("audio files", () => {
  const a = info({ vcodec: undefined, acodec: "flac", audio: [{ index: 0, codec: "flac", default: true }] });
  assert.deepEqual(decidePlayback(a, ".flac", { containers: ["flac"], video: [], audio: ["flac"] }, {}, true), { mode: "direct" });
  const p = hls(decidePlayback(a, ".flac", WEB, {}, true));
  assert.deepEqual([p.video, p.audio], ["none", "aac"]);
});

test("videoArgs / buildHlsArgs", () => {
  const base = { mode: "hls" as const, audio: "aac" as const, reasons: [] };
  assert.deepEqual(videoArgs("libx264", { ...base, video: "copy" }), ["-c:v", "copy"]);
  assert.deepEqual(videoArgs("libx264", { ...base, video: "none" }), ["-vn"]);
  assert.ok(videoArgs("h264_nvenc", { ...base, video: "h264" }).includes("h264_nvenc"));
  const va = videoArgs("h264_vaapi", { ...base, video: "h264", height: 720 }, true).join(" ");
  assert.match(va, /-vf scale=-2:720,format=nv12,hwupload/); // software filter first, then upload to the GPU
  assert.match(videoArgs("h264_vaapi", { ...base, video: "h264" }, true).join(" "), /-vf format=nv12,hwupload/);
  assert.match(buildHlsArgs("a.mkv", { ...base, video: "h264" }, 0, "h264_vaapi", "o").join(" "), /-init_hw_device vaapi=va:\/dev\/dri\/renderD128.* -i a.mkv/);
  assert.ok(!buildHlsArgs("a.mkv", { ...base, video: "h264" }, 0, "libx264", "o").join(" ").includes("-init_hw_device"));
  // full GPU pipeline: decode + scale + encode on the GPU, unless a software filter is needed or the retry asks for software
  const gpu = buildHlsArgs("a.mkv", { ...base, video: "h264", height: 720 }, 0, "h264_vaapi", "o").join(" ");
  assert.match(gpu, /-hwaccel vaapi -hwaccel_device va -hwaccel_output_format vaapi -i a.mkv/);
  assert.match(gpu, /-vf scale_vaapi=w=-2:h=720:format=nv12/);
  assert.ok(!buildLiveArgs("http://x/s", "h264_vaapi", "o").join(" ").includes("-hwaccel")); // live: software decode, GPU encode
  assert.match(buildLiveArgs("http://x/s", "libx264", "o").join(" "), /-rw_timeout 15000000 -i http:\/\/x\/s/); // a stalled source ends the process
  assert.match(buildLiveArgs("http://x/a.m3u8", "libx264", "o").join(" "), /-reconnect 1 .* -i /); // playlists reconnect
  assert.match(buildLiveArgs("http://x/s", "h264_vaapi", "o").join(" "), /-vf scale=-2:720,format=nv12,hwupload/);
  assert.ok(!buildHlsArgs("a.mkv", { ...base, video: "h264" }, 0, "h264_vaapi", "o", true).join(" ").includes("-hwaccel"));
  assert.ok(!buildHlsArgs("a.mkv", { ...base, video: "h264", tonemap: true }, 0, "h264_vaapi", "o").join(" ").includes("-hwaccel"));
  assert.ok(!buildHlsArgs("a.mkv", { ...base, video: "copy" }, 0, "h264_vaapi", "o").join(" ").includes("-hwaccel"));
  assert.ok(!buildHlsArgs("a.mkv", { ...base, video: "h264" }, 0, "h264_nvenc", "o").join(" ").includes("-hwaccel"));
  assert.ok(videoArgs("libx264", { ...base, video: "h264", height: 720 }).join(" ").includes("scale=-2:720"));

  const args = buildHlsArgs("/m/f.mkv", { ...base, video: "h264", audioIndex: 3, bitrateK: 4000 }, 90, "libx264", "/tmp/s");
  const j = args.join(" ");
  assert.ok(args.indexOf("-ss") < args.indexOf("-i"), "seek before input");
  assert.ok(j.includes("-map 0:3"));
  assert.ok(j.includes("-copyts") && j.includes("-muxdelay 0"));
  assert.ok(j.includes("-hls_playlist_type event"));
  assert.ok(!buildHlsArgs("/m/f.mkv", { ...base, video: "copy" }, 0, "libx264", "/t").includes("-ss"));
  // audio copy is only used from the start; after a seek it is re-encoded so it begins at the seek point
  const copyAudio = { ...base, audio: "copy" as const, video: "copy" as const };
  assert.ok(buildHlsArgs("/m/f.mkv", copyAudio, 0, "libx264", "/t").join(" ").includes("-c:a copy"));
  assert.ok(buildHlsArgs("/m/f.mkv", copyAudio, 30, "libx264", "/t").join(" ").includes("-c:a aac"));
  assert.ok(buildHlsArgs("/m/f.mkv", { ...base, video: "copy" }, 0, "libx264", "/t").join(" ").includes("-map 0:a:0?"));
});

test("pickLanAddress skips virtual, link-local and Tailscale adapters", () => {
  const nic = (address: string, internal = false) => ({ name: "", address, family: "IPv4", internal });
  assert.equal(pickLanAddress({
    "vEthernet (WSL)": [nic("172.18.0.1")],
    "Ethernet": [nic("169.254.3.4")],
    "Tailscale": [nic("100.101.102.103")],
    "Wi-Fi": [nic("192.168.1.20")],
    "Loopback": [nic("127.0.0.1", true)],
  }), "192.168.1.20");
  assert.equal(pickLanAddress({ a: [nic("10.0.0.5")], b: [nic("192.168.1.9")] }), "192.168.1.9");
  assert.equal(pickLanAddress({ a: [nic("10.0.0.5")] }), "10.0.0.5");
  assert.equal(pickLanAddress({ "vEthernet": [nic("172.17.0.1")] }), undefined);
  assert.equal(pickLanAddress({}), undefined);
});

test("burn-in forces a video re-encode; HDR is tone-mapped only when re-encoding", () => {
  const p = hls(decidePlayback(info(), ".mp4", WEB, { burnSub: 5 }));
  assert.deepEqual([p.video, p.burnSub, p.tonemap], ["h264", 5, undefined]);
  const args = buildHlsArgs("a.mkv", p, 0, "libx264", "out").join(" ");
  assert.match(args, /-filter_complex \[0:v:0\]null\[b\];\[b\]\[0:5\]overlay\[v\] -map \[v\]/);
  assert.ok(!args.includes("-vf"));
  assert.ok(!args.includes("-discard"));
  const resumed = buildHlsArgs("a.m2ts", p, 17, "libx264", "out").join(" ");
  assert.match(resumed, /-ss 17 -f mpegts -i a\.m2ts -discard all -discard:5 none -f mpegts -i a\.m2ts/);
  assert.match(resumed, /\[b\]\[1:5\]overlay\[v\]/);
  assert.ok(!buildHlsArgs("a.mkv", { ...p, burnSub: undefined }, 17, "libx264", "out").includes("-discard"));
  const hdr = hls(decidePlayback(info({ hdr: true, vcodec: "hevc" }), ".mkv", { ...WEB, video: ["h264", "hevc"] }, { burnSub: 5, maxHeight: 720 }));
  assert.ok(hdr.tonemap);
  assert.match(buildHlsArgs("a.mkv", hdr, 0, "libx264", "out").join(" "), /tonemap=tonemap=hable.*overlay,scale=-2:720\[v\]/);
  const plain = hls(decidePlayback(info({ hdr: true, vcodec: "hevc" }), ".mkv", { ...WEB, video: ["h264", "hevc"] }));
  assert.equal(plain.video, "copy"); // client can decode HEVC: no re-encode, no tone-map
  assert.equal(hls(decidePlayback(info({ hdr: true }), ".mkv", WEB, { maxHeight: 720 })).tonemap, true);
  assert.deepEqual(decidePlayback(info(), ".mp4", WEB, { burnSub: 5 }, true), { mode: "direct" }); // audio files never burn
});

test("live: ffmpeg's stream list gives the audio tracks and picture subtitles; a chosen track becomes the map", async () => {
  const { parseStreams } = await import("../hls.js");
  const log = [
    "Input #0, mpegts, from 'http://x/s':",
    "  Stream #0:0[0x100]: Video: mpeg2video, yuv420p, 1920x1080",
    "  Stream #0:1[0x101](eng): Audio: ac3, 48000 Hz, 5.1(side), fltp",
    "  Stream #0:2[0x102](spa): Audio: ac3, 48000 Hz, stereo, fltp",
    "  Stream #0:3[0x103](eng): Subtitle: dvb_subtitle",
    "  Stream #0:4[0x104](eng): Subtitle: dvb_teletext",
    "Output #0, hls, to 'o/index.m3u8':",
    "  Stream #0:1: Audio: aac",
  ].join("\n");
  const t = parseStreams(log);
  assert.deepEqual(t.audio.map((a) => [a.index, a.lang, a.codec]), [[1, "eng", "ac3"], [2, "spa", "ac3"]]);
  assert.deepEqual(t.subs.map((a) => a.index), [3]); // teletext is text, cannot be burned in
  const a = buildLiveArgs("http://x/s", "libx264", "o", { audio: 2 }).join(" ");
  assert.match(a, /-map 0:2 /);
  const b = buildLiveArgs("http://x/s", "libx264", "o", { sub: 3 }).join(" ");
  assert.match(b, /\[b\]\[0:3\]overlay,scale=-2:720\[v\]/);
});

test("buildLiveArgs: a sharing app's stream is already encoded, so it is copied, unless a track or subtitle is picked", () => {
  const u = "http://127.0.0.1:8080/agent-relay/KEY/3/hdhr/auto/v7.1";
  const a = buildLiveArgs(u, "libx264", "o").join(" ");
  assert.match(a, /-c:v copy -c:a copy/); assert.ok(!a.includes("libx264"));
  assert.match(buildLiveArgs(u, "libx264", "o", { audio: 2 }).join(" "), /-c:a aac/);
});
