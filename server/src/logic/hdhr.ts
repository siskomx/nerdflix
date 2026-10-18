import { crc32 } from "node:zlib";

// HDHomeRun network devices: HTTP /discover.json and /lineup.json, MPEG-TS at http://<ip>:5004/auto/v<channel>.
// Pure helpers only; the network calls live in live.ts.

export interface HdhrDevice { name: string; model: string; tuners: number; deviceId: string; baseUrl: string; deviceAuth: string }
export interface HdhrChannel { ref: string; number: number; name: string; hd: boolean }

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

export function parseDiscover(j: unknown, fallbackBase: string): HdhrDevice | string {
  const o = j as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || (!o.DeviceID && !o.ModelNumber && !o.FriendlyName)) return "not an HDHomeRun device";
  return {
    name: str(o.FriendlyName, 60) || "HDHomeRun", model: str(o.ModelNumber, 40), deviceId: str(o.DeviceID, 16),
    tuners: Number.isInteger(o.TunerCount) && (o.TunerCount as number) > 0 ? (o.TunerCount as number) : 2,
    baseUrl: fallbackBase, deviceAuth: str(o.DeviceAuth, 200),
  };
}

/** Channels from /lineup.json. DRM-protected and malformed entries are dropped. `ref` is the guide number ("7.1"), the only thing ever put in a stream URL. */
export function parseLineup(j: unknown): HdhrChannel[] {
  if (!Array.isArray(j)) return [];
  const out: HdhrChannel[] = [];
  for (const e of j as Record<string, unknown>[]) {
    const ref = str(e?.GuideNumber, 12);
    if (!/^\d{1,4}(\.\d{1,3})?$/.test(ref) || e.DRM) continue;
    out.push({ ref, number: Math.floor(parseFloat(ref)), name: str(e.GuideName, 120) || `Channel ${ref}`, hd: !!e.HD });
  }
  return out;
}

/**
 * SiliconDust's cloud guide (api.hdhomerun.com/api/guide.php?DeviceAuth=...): [{GuideNumber, Guide: [{StartTime, EndTime, Title, EpisodeTitle, Synopsis}]}], times in unix seconds.
 * The channel id of each programme is the GuideNumber, which is the channel `ref` of the source.
 */
export function parseHdhrGuide(j: unknown): { channel: string; start: number; stop: number; title: string; desc: string }[] {
  if (!Array.isArray(j)) return [];
  const out: { channel: string; start: number; stop: number; title: string; desc: string }[] = [];
  for (const c of j as Record<string, unknown>[]) {
    const channel = str(c?.GuideNumber, 12);
    if (!channel || !Array.isArray(c.Guide)) continue;
    for (const p of c.Guide as Record<string, unknown>[]) {
      const s = Number(p?.StartTime), e = Number(p?.EndTime), title = str(p?.Title, 200);
      if (!title || !(s > 0) || !(e > s)) continue;
      const ep = str(p.EpisodeTitle, 200);
      out.push({ channel, start: s * 1000, stop: e * 1000, title, desc: [ep, str(p.Synopsis, 1000)].filter(Boolean).join(". ") });
    }
  }
  return out;
}

/** A bare device address streams from port 5004; an address with a path (a sharing app's relay) streams from under that path. */
export function hdhrStreamUrl(sourceUrl: string, ref: string): string | undefined {
  if (!/^\d{1,4}(\.\d{1,3})?$/.test(ref)) return undefined;
  const u = new URL(sourceUrl);
  return u.pathname.length > 1 ? `${u.origin}${u.pathname.replace(/\/$/, "")}/auto/v${ref}` : `http://${u.hostname}:5004/auto/v${ref}`;
}

// ---- LAN discovery (UDP 65001): [type u16][len u16][tag u8 len u8 value]...[crc32 LE]
export const DISCOVER_PORT = 65001;

function tlv(tag: number, value: Buffer) { return Buffer.concat([Buffer.from([tag, value.length]), value]); }

export function discoverRequest(): Buffer {
  const payload = Buffer.concat([tlv(0x01, Buffer.from([0, 0, 0, 1])), tlv(0x02, Buffer.from([0xff, 0xff, 0xff, 0xff]))]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0x0002, 0); head.writeUInt16BE(payload.length, 2);
  const body = Buffer.concat([head, payload]);
  const crc = Buffer.alloc(4); crc.writeUInt32LE(crc32(body), 0);
  return Buffer.concat([body, crc]);
}

/** Base URL ("http://192.168.1.50:80") from a discover reply, or undefined if it is not a valid reply. */
export function parseDiscoverReply(b: Buffer): string | undefined {
  if (b.length < 8 || b.readUInt16BE(0) !== 0x0003) return undefined;
  const len = b.readUInt16BE(2);
  if (4 + len + 4 !== b.length || b.readUInt32LE(4 + len) !== crc32(b.subarray(0, 4 + len))) return undefined;
  let i = 4;
  while (i + 2 <= 4 + len) {
    const tag = b[i]; let n = b[i + 1]; i += 2;
    if (n & 0x80) { n = (n & 0x7f) | (b[i] << 7); i += 1; }
    if (i + n > 4 + len) return undefined;
    if (tag === 0x2a) { const u = b.toString("utf8", i, i + n); return /^http:\/\/[\w.\-:]+$/.test(u) ? u : undefined; }
    i += n;
  }
  return undefined;
}
