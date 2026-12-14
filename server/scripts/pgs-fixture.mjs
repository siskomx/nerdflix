import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const packet = (time, type, payload) => {
  const header = Buffer.alloc(13);
  header.write("PG");
  header.writeUInt32BE(time * 90_000, 2);
  header.writeUInt32BE(time * 90_000, 6);
  header[10] = type;
  header.writeUInt16BE(payload.length, 11);
  return Buffer.concat([header, payload]);
};
// A solid white 60x20 bitmap at x=40, y=56 on a 160x90 canvas.
const rowPixels = Buffer.from([0, 0x80 | 60, 1, 0, 0]);
const picture = Buffer.concat(Array.from({ length: 20 }, () => rowPixels));
const object = Buffer.from("000000c0000000003c0014", "hex");
object.writeUIntBE(picture.length + 4, 4, 3);
export const writePgsCue = (path, from, to) => writeFileSync(path, Buffer.concat([
  packet(from, 0x16, Buffer.from("00a0005a100001800000010000000000280038", "hex")),
  packet(from, 0x17, Buffer.from("010000280038003c0014", "hex")),
  packet(from, 0x14, Buffer.from("0000001080800001eb8080ff", "hex")),
  packet(from, 0x15, Buffer.concat([object, picture])),
  packet(from, 0x80, Buffer.alloc(0)),
  packet(to, 0x16, Buffer.from("00a0005a10000200000000", "hex")),
  packet(to, 0x80, Buffer.alloc(0)),
]));
export const subtitlePixel = (bytes, time) => execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ss", time,
  "-vf", "crop=2:2:60:60,scale=1:1", "-frames:v", "1", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
  { input: bytes });

export function makeLongPgsFixture(root, longMovie) {
  const seekAt = 5100;
  const loop = join(root, "pgs-loop.mkv");
  const lateCue = join(root, "late-cue.sup");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=24:d=4",
    "-f", "lavfi", "-i", "sine=frequency=480:duration=4", "-c:v", "libx264", "-threads", "1",
    "-b:v", "240k", "-minrate", "240k", "-maxrate", "240k", "-bufsize", "480k", "-x264-params", "nal-hrd=cbr",
    "-c:a", "aac", loop]);
  writePgsCue(lateCue, seekAt - 4, seekAt + 2);
  execFileSync("ffmpeg", ["-v", "error", "-stream_loop", "1349", "-i", loop, "-f", "sup", "-i", lateCue,
    "-map", "0:v:0", "-map", "0:a:0", "-map", "1:s:0", "-c", "copy", "-copyts", "-t", "5400", longMovie], { timeout: 120_000 });
  const longMetadata = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json",
    longMovie], { encoding: "utf8" }));
  const duration = Number(longMetadata.format.duration);
  assert.ok(Math.abs(duration - 5400) < 1, "fixture duration is " + duration);
  const times = execFileSync("ffprobe", ["-v", "error", "-select_streams", "s:0", "-show_entries",
    "packet=pts_time", "-of", "csv=p=0", longMovie], { encoding: "utf8" }).trim().split(/\r?\n/).map(Number);
  assert.equal(times.length, 2);
  assert.ok(Math.abs(times[0] - (seekAt - 4)) <= 0.1 && Math.abs(times[1] - (seekAt + 2)) <= 0.1);
  return seekAt;
}
