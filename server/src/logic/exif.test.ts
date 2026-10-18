import { test } from "node:test";
import assert from "node:assert/strict";
import { parseExif } from "./exif.js";

/** Minimal little-endian JPEG with an EXIF block: orientation, DateTimeOriginal and GPS 52°30'0" N, 13°24'36" E. */
function jpeg(): Buffer {
  const t = Buffer.alloc(300);
  t.write("II", 0); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4);
  const entry = (o: number, tag: number, type: number, count: number, val: number) => { t.writeUInt16LE(tag, o); t.writeUInt16LE(type, o + 2); t.writeUInt32LE(count, o + 4); t.writeUInt32LE(val, o + 8); };
  t.writeUInt16LE(3, 8); entry(10, 0x0112, 3, 1, 6); entry(22, 0x8769, 4, 1, 60); entry(34, 0x8825, 4, 1, 120); // IFD0 at 8
  t.writeUInt16LE(1, 60); entry(62, 0x9003, 2, 20, 90); // Exif IFD at 60, date text at 90
  t.write("2021:07:04 18:30:15\0", 90, "latin1");
  t.writeUInt16LE(4, 120); entry(122, 1, 2, 2, 0x4e); entry(134, 2, 5, 3, 180); entry(146, 3, 2, 2, 0x45); entry(158, 4, 5, 3, 220); // GPS IFD at 120
  [[52, 1], [30, 1], [0, 1]].forEach(([n, d], i) => { t.writeUInt32LE(n, 180 + i * 8); t.writeUInt32LE(d, 184 + i * 8); });
  [[13, 1], [24, 1], [36, 1]].forEach(([n, d], i) => { t.writeUInt32LE(n, 220 + i * 8); t.writeUInt32LE(d, 224 + i * 8); });
  const app1 = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), t]);
  const hdr = Buffer.alloc(4); hdr.writeUInt16BE(0xffe1, 0); hdr.writeUInt16BE(app1.length + 2, 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), hdr, app1, Buffer.from([0xff, 0xd9])]);
}

test("parseExif reads date, position and orientation", () => {
  const e = parseExif(jpeg());
  assert.equal(e.taken, Date.UTC(2021, 6, 4, 18, 30, 15));
  assert.equal(e.orientation, 6);
  assert.ok(Math.abs(e.lat! - 52.5) < 1e-6 && Math.abs(e.lon! - 13.41) < 1e-6, `${e.lat},${e.lon}`);
});

test("parseExif: no EXIF or garbage gives an empty result", () => {
  assert.deepEqual(parseExif(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), {});
  assert.deepEqual(parseExif(Buffer.from("not a jpeg")), {});
});
