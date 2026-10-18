export interface Exif { taken?: number; lat?: number; lon?: number; orientation?: number }

/** Reads capture time (as if UTC, EXIF has no zone), GPS position and orientation from the EXIF block of a JPEG. Anything unreadable is left out. */
export function parseExif(buf: Uint8Array): Exif {
  const out: Exif = {};
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  try {
    if (v.getUint16(0) !== 0xffd8) return out;
    let p = 2, tiff = -1;
    while (p + 4 < buf.length && v.getUint8(p) === 0xff) {
      const marker = v.getUint8(p + 1), len = v.getUint16(p + 2);
      if (marker === 0xe1 && v.getUint32(p + 4) === 0x45786966) { tiff = p + 10; break; } // "Exif"
      if (marker === 0xda) break;
      p += 2 + len;
    }
    if (tiff < 0) return out;
    const le = v.getUint16(tiff) === 0x4949;
    const u16 = (o: number) => v.getUint16(o, le), u32 = (o: number) => v.getUint32(o, le);
    const SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8];
    const ifd = (off: number) => {
      const m = new Map<number, { type: number; count: number; at: number }>();
      const n = u16(tiff + off);
      for (let i = 0; i < n; i++) {
        const e = tiff + off + 2 + i * 12, type = u16(e + 2), count = u32(e + 4), bytes = (SIZE[type] ?? 1) * count;
        m.set(u16(e), { type, count, at: bytes <= 4 ? e + 8 : tiff + u32(e + 8) });
      }
      return m;
    };
    const text = (e: { at: number; count: number }) => String.fromCharCode(...buf.subarray(e.at, e.at + e.count - 1));
    const rational = (e: { at: number }, i: number) => { const d = u32(e.at + i * 8 + 4); return d ? u32(e.at + i * 8) / d : 0; };
    const root = ifd(u32(tiff + 4));
    const o = root.get(0x0112);
    if (o) out.orientation = u16(o.at);
    const ex = root.get(0x8769);
    if (ex) {
      const d = ifd(u32(ex.at)).get(0x9003);
      const m = d && /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(text(d));
      if (m && +m[1] > 1900) out.taken = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    }
    const gp = root.get(0x8825);
    if (gp) {
      const g = ifd(u32(gp.at)), la = g.get(2), lo = g.get(4), lr = g.get(1), or = g.get(3);
      if (la && lo && lr && or && la.count === 3 && lo.count === 3) {
        const deg = (e: { at: number }) => rational(e, 0) + rational(e, 1) / 60 + rational(e, 2) / 3600;
        const lat = deg(la) * (text(lr) === "S" ? -1 : 1), lon = deg(lo) * (text(or) === "W" ? -1 : 1);
        if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon)) { out.lat = lat; out.lon = lon; }
      }
    }
  } catch { /* truncated or odd EXIF: keep what was read */ }
  return out;
}
