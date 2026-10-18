/** Per-profile playback limits. null = no limit. Hours are 0-23 in the server's local time; from > to wraps past midnight (22 to 6). */
export interface Limits { maxStreams: number | null; maxHeight: number | null; hoursFrom: number | null; hoursTo: number | null }

export function parseLimits(o: Record<string, unknown>): Partial<Limits> | string {
  const out: Partial<Limits> = {};
  for (const [k, lo, hi] of [["maxStreams", 1, 20], ["maxHeight", 240, 4320], ["hoursFrom", 0, 23], ["hoursTo", 0, 23]] as const) {
    const v = o[k];
    if (v === undefined) continue;
    if (v !== null && !(Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi)) return `bad ${k}`;
    out[k] = v as number | null;
  }
  return out;
}

/** Whether playback may start at `date`. Both ends must be set to restrict; equal ends are refused at save time. */
export function withinHours(l: Pick<Limits, "hoursFrom" | "hoursTo">, date: Date): boolean {
  if (l.hoursFrom == null || l.hoursTo == null || l.hoursFrom === l.hoursTo) return true;
  const h = date.getHours();
  return l.hoursFrom < l.hoursTo ? h >= l.hoursFrom && h < l.hoursTo : h >= l.hoursFrom || h < l.hoursTo;
}

export const capHeight = (limit: number | null, asked: number | undefined): number | undefined => limit == null ? asked : Math.min(limit, asked ?? limit);

export interface Playing { key: string; profile: number; mediaId: number; title: string; since: number; last: number }
/** Who is playing what right now. Clients report progress every few seconds, so an entry not touched for `ttl` is a stopped player. */
export class NowPlaying {
  private m = new Map<string, Playing>();
  constructor(private ttl = 120_000) {}
  start(key: string, profile: number, mediaId: number, title: string, now = Date.now()) {
    const cur = this.m.get(key);
    this.m.set(key, { key, profile, mediaId, title, since: cur?.mediaId === mediaId ? cur.since : now, last: now });
  }
  /** Progress report: keeps the entry alive only for the item it was started with. */
  beat(key: string, mediaId: number, now = Date.now()) { const p = this.m.get(key); if (p?.mediaId === mediaId) p.last = now; }
  stop(key: string) { this.m.delete(key); }
  active(now = Date.now()): Playing[] { for (const [k, p] of this.m) if (now - p.last > this.ttl) this.m.delete(k); return [...this.m.values()]; }
  /** Other players of this profile (the asking client does not count: starting a new item replaces its own). */
  others(profile: number, key: string, now = Date.now()) { return this.active(now).filter((p) => p.profile === profile && p.key !== key).length; }
}
