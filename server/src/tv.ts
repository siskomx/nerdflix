import type { DatabaseSync } from "node:sqlite";
import { guide, whatIsOn, type Channel, type ChannelItem } from "./logic/channel.js";
import { itemsByIds, vis, type Item } from "./media.js";

export type Source = { type: "movies" } | { type: "shows" } | { type: "genre"; value: string } | { type: "show"; value: string };
export interface ChannelRow { id: number; number: number; name: string; source: Source; epoch: number; hidden: boolean }

/** Every auto channel counts from the same moment, so the programme does not move when channels are re-created. */
export const EPOCH = Date.UTC(2024, 0, 1);

const safe = (s: string) => !/["\%_]/.test(s); // interpolated into a LIKE over JSON text

export function parseSource(b: unknown): Source | string {
  const o = b as { type?: string; value?: unknown } | null;
  if (!o || typeof o !== "object") return "bad source";
  if (o.type === "movies" || o.type === "shows") return { type: o.type };
  if ((o.type === "genre" || o.type === "show") && typeof o.value === "string" && o.value && o.value.length < 120 && safe(o.value)) return { type: o.type, value: o.value };
  return "bad source";
}

const rowOf = (r: Record<string, unknown>): ChannelRow => ({ id: r.id as number, number: r.number as number, name: r.name as string, source: JSON.parse(r.source as string), epoch: r.epoch as number, hidden: !!r.hidden });
export const channels = (d: DatabaseSync, includeHidden = false): ChannelRow[] =>
  d.prepare(`SELECT * FROM channels ${includeHidden ? "" : "WHERE hidden = 0"} ORDER BY number, id`).all().map(rowOf);
export const channelById = (d: DatabaseSync, id: number): ChannelRow | undefined => {
  const r = d.prepare("SELECT * FROM channels WHERE id = ?").get(id);
  return r ? rowOf(r) : undefined;
};

/** Playable items of a channel as the given profile may see them. */
export function itemsOf(d: DatabaseSync, src: Source, pid: number): ChannelItem[] {
  const where = ["m.missing = 0", "m.kind = 'video'", "m.duration > 0"], args: string[] = [];
  if (src.type === "movies") where.push("m.season IS NULL");
  else if (src.type === "shows") where.push("m.season IS NOT NULL");
  else if (src.type === "genre") { where.push("m.genres LIKE ?"); args.push(`%"${src.value}"%`); }
  else { where.push("m.show_key = ?"); args.push(src.value); }
  return (d.prepare(`SELECT m.id, m.duration FROM media m WHERE ${where.join(" AND ")}${vis(d, pid)} ORDER BY m.id`).all(...args) as { id: number; duration: number }[])
    .map((r) => ({ id: r.id, duration: r.duration }));
}

/** Create the default channels from the library: Movies, TV Shows, a channel per common genre and per show with enough episodes. Idempotent. */
export function generateChannels(d: DatabaseSync): number {
  const have = new Set((d.prepare("SELECT source FROM channels").all() as { source: string }[]).map((r) => r.source));
  let next = ((d.prepare("SELECT max(number) n FROM channels").get() as { n: number | null }).n ?? 0) + 1, made = 0;
  const add = (name: string, src: Source, minItems: number) => {
    const key = JSON.stringify(src);
    if (have.has(key) || itemsOf(d, src, 1).length < minItems) return;
    d.prepare("INSERT INTO channels (number, name, source, epoch) VALUES (?, ?, ?, ?)").run(next++, name, key, EPOCH);
    have.add(key); made++;
  };
  add("Movies", { type: "movies" }, 2);
  add("TV Shows", { type: "shows" }, 2);
  const genres = new Map<string, number>();
  for (const r of d.prepare("SELECT genres FROM media WHERE missing = 0 AND kind = 'video' AND season IS NULL AND duration > 0 AND genres IS NOT NULL").all() as { genres: string }[])
    for (const g of JSON.parse(r.genres) as string[]) genres.set(g, (genres.get(g) ?? 0) + 1);
  for (const [g] of [...genres].filter(([g, n]) => n >= 4 && safe(g)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8)) add(g, { type: "genre", value: g }, 4);
  for (const s of d.prepare("SELECT show_key k, min(title) t, count(*) c FROM media WHERE missing = 0 AND season IS NOT NULL AND duration > 0 GROUP BY show_key HAVING c >= 3 ORDER BY t").all() as { k: string; t: string }[])
    if (safe(s.k)) add(s.t, { type: "show", value: s.k }, 3);
  return made;
}

export interface GuideSlot { start: number; end: number; item: Item }
export interface GuideRow { id: number; number: number; name: string; now: GuideSlot & { offset: number }; slots: GuideSlot[] }

/** Guide for the channels this profile can watch (a channel with nothing visible to it is left out). `at` and window in ms. */
export function guideFor(d: DatabaseSync, pid: number, at: number, windowMs: number): GuideRow[] {
  const rows: GuideRow[] = [];
  for (const c of channels(d)) {
    const ch: Channel = { id: c.id, epoch: c.epoch, items: itemsOf(d, c.source, pid) };
    const now = whatIsOn(ch, at);
    if (!now) continue;
    const slots = guide(ch, at, at + windowMs, 200);
    const items = new Map(itemsByIds(d, [...new Set(slots.map((s) => s.item.id))], pid).map((i) => [i.id, i]));
    const fill = (s: { start: number; end: number; item: ChannelItem }): GuideSlot | undefined => { const item = items.get(s.item.id); return item && { start: s.start, end: s.end, item }; };
    const cur = fill(now);
    if (!cur) continue;
    rows.push({ id: c.id, number: c.number, name: c.name, now: { ...cur, offset: now.offset }, slots: slots.flatMap((s) => fill(s) ?? []) });
  }
  return rows;
}

export function nowOn(d: DatabaseSync, id: number, pid: number, at: number) {
  const c = channelById(d, id);
  if (!c || c.hidden) return undefined;
  const ch: Channel = { id: c.id, epoch: c.epoch, items: itemsOf(d, c.source, pid) };
  const now = whatIsOn(ch, at);
  if (!now) return undefined;
  const items = new Map(itemsByIds(d, [now.item.id, now.next.item.id], pid).map((i) => [i.id, i]));
  const item = items.get(now.item.id), nextItem = items.get(now.next.item.id);
  return item && nextItem ? { channel: { id: c.id, number: c.number, name: c.name }, now: { start: now.start, end: now.end, offset: now.offset, item }, next: { start: now.next.start, end: now.next.end, item: nextItem } } : undefined;
}
