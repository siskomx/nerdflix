import type { DatabaseSync } from "node:sqlite";

export type LiveType = "hdhomerun" | "xtream" | "m3u";
export interface LiveSourceRow { id: number; type: LiveType; name: string; url: string; enabled: boolean; hasCredentials: boolean; hasGuide: boolean; refreshedAt: number | null; channels: number; epgUrl: string | null; maxConn: number | null }
export interface LiveChannelRow { id: number; sourceId: number; number: number; name: string; logo: string | null; group: string | null; hidden: boolean }
export interface SourceInput { type: LiveType; name: string; url: string; username: string | null; password: string | null; epgUrl: string | null; content: string | null }

const TYPES = new Set<string>(["hdhomerun", "xtream", "m3u"]);

/** Normalise a provider URL: http(s) only, no embedded credentials, no fragment. HDHomeRun may be given as a bare host/IP. Returns the URL or an error text. */
export function parseUrl(raw: unknown, type: string): string {
  let s = String(raw ?? "").trim();
  if (!s || s.length > 500) return "url required";
  if (type === "hdhomerun" && !/^https?:\/\//i.test(s)) s = "http://" + s;
  let u: URL;
  try { u = new URL(s); } catch { return "bad url"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "url must be http or https";
  if (u.username || u.password) return "put credentials in the username/password fields, not the url";
  u.hash = "";
  return u.toString().replace(/\/$/, "");
}
const isUrl = (s: string) => /^https?:\/\//.test(s);

export function parseSourceInput(b: unknown): SourceInput | string {
  const o = (b ?? {}) as Record<string, unknown>;
  if (typeof o.type !== "string" || !TYPES.has(o.type)) return "bad type";
  const name = String(o.name ?? "").trim().slice(0, 60);
  if (!name) return "name required";
  // A pasted/uploaded M3U has no address; it is stored and re-parsed on refresh.
  const content = o.type === "m3u" && typeof o.content === "string" && o.content.trim() ? o.content : null;
  if (content && content.length > 30_000_000) return "list is too large";
  const url = content && !o.url ? "upload://pasted" : parseUrl(o.url, o.type);
  if (!content && !isUrl(url)) return url;
  let epgUrl: string | null = null;
  if (typeof o.epgUrl === "string" && o.epgUrl.trim()) { epgUrl = parseUrl(o.epgUrl, "m3u"); if (!isUrl(epgUrl)) return "guide " + epgUrl; }
  const user = typeof o.username === "string" && o.username ? o.username.slice(0, 200) : null;
  const pass = typeof o.password === "string" && o.password ? o.password.slice(0, 200) : null;
  if (o.type === "xtream" && (!user || !pass)) return "xtream needs username and password";
  return { type: o.type as LiveType, name, url, username: user, password: pass, epgUrl, content };
}

// Credentials live only in live_sources.username/password. Nothing below returns them; stream URLs are built server-side (G6).
const srcRow = (r: Record<string, unknown>): LiveSourceRow => ({
  id: r.id as number, type: r.type as LiveType, name: r.name as string, url: r.url as string, enabled: !!r.enabled,
  hasCredentials: !!(r.username || r.password), hasGuide: !!(r.epg_url || r.type === "xtream" || r.type === "hdhomerun"), refreshedAt: (r.refreshed_at as number) ?? null, channels: (r.n as number) ?? 0, epgUrl: (r.epg_url as string) ?? null, maxConn: (r.max_conn as number) ?? null });

export const liveSources = (d: DatabaseSync): LiveSourceRow[] =>
  d.prepare("SELECT s.*, (SELECT count(*) FROM live_channels c WHERE c.source_id = s.id) n FROM live_sources s ORDER BY s.id").all().map(srcRow);
export const liveSource = (d: DatabaseSync, id: number): LiveSourceRow | undefined =>
  liveSources(d).find((s) => s.id === id);

export function addSource(d: DatabaseSync, i: SourceInput): LiveSourceRow {
  const id = Number(d.prepare("INSERT INTO live_sources (type, name, url, username, password, epg_url, content) VALUES (?, ?, ?, ?, ?, ?, ?)").run(i.type, i.name, i.url, i.username, i.password, i.epgUrl, i.content).lastInsertRowid);
  return liveSource(d, id)!;
}

/** Update name/url/enabled; username/password only when sent (empty string clears). Undefined = not found, string = error. */
export function updateSource(d: DatabaseSync, id: number, b: Record<string, unknown>): LiveSourceRow | string | undefined {
  const cur = d.prepare("SELECT * FROM live_sources WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!cur) return undefined;
  let url = cur.url as string;
  if (b.url !== undefined) { const u = parseUrl(b.url, cur.type as string); if (!isUrl(u)) return u; url = u; }
  let epg = cur.epg_url as string | null;
  if (typeof b.epgUrl === "string") { if (!b.epgUrl.trim()) epg = null; else { const e = parseUrl(b.epgUrl, "m3u"); if (!isUrl(e)) return "guide " + e; epg = e; } }
  const pick = (k: string, old: unknown) => (typeof b[k] === "string" ? ((b[k] as string).slice(0, 200) || null) : old);
  d.prepare("UPDATE live_sources SET name = ?, url = ?, enabled = ?, username = ?, password = ?, epg_url = ? WHERE id = ?").run(
    typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 60) : cur.name as string, url, (b.enabled ?? !!cur.enabled) ? 1 : 0,
    pick("username", cur.username) as string | null, pick("password", cur.password) as string | null, epg, id);
  if (b.maxConn !== undefined) d.prepare("UPDATE live_sources SET max_conn = ? WHERE id = ?").run(Number(b.maxConn) >= 1 ? Math.trunc(Number(b.maxConn)) : null, id); // empty = the server default
  return liveSource(d, id);
}

export const deleteSource = (d: DatabaseSync, id: number) => d.prepare("DELETE FROM live_sources WHERE id = ?").run(id).changes > 0;

export interface ImportedChannel { ref: string; number?: number; name: string; logo?: string; group?: string; epgId?: string; streamUrl?: string }

/** Replace a source's channel list, keeping the user's hidden flag by ref. Returns the stored count. */
export function replaceChannels(d: DatabaseSync, sourceId: number, list: ImportedChannel[]): number {
  const hidden = new Set((d.prepare("SELECT ref FROM live_channels WHERE source_id = ? AND hidden = 1").all(sourceId) as { ref: string }[]).map((r) => r.ref));
  d.exec("BEGIN");
  try {
    d.prepare("DELETE FROM live_channels WHERE source_id = ?").run(sourceId);
    const ins = d.prepare("INSERT OR IGNORE INTO live_channels (source_id, number, name, logo, grp, ref, hidden, epg_id, stream_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    list.forEach((c, i) => ins.run(sourceId, c.number ?? i + 1, c.name.slice(0, 120), c.logo ?? null, c.group ?? null, c.ref, hidden.has(c.ref) ? 1 : 0, c.epgId ?? null, c.streamUrl ?? null));
    d.exec("COMMIT");
  } catch (e) { d.exec("ROLLBACK"); throw e; }
  return (d.prepare("SELECT count(*) n FROM live_channels WHERE source_id = ?").get(sourceId) as { n: number }).n;
}

export const liveChannels = (d: DatabaseSync, includeHidden = false): LiveChannelRow[] =>
  (d.prepare(`SELECT c.* FROM live_channels c JOIN live_sources s ON s.id = c.source_id WHERE s.enabled = 1 ${includeHidden ? "" : "AND c.hidden = 0"} ORDER BY c.number, c.id`).all() as Record<string, unknown>[])
    .map((r) => ({ id: r.id as number, sourceId: r.source_id as number, number: r.number as number, name: r.name as string, logo: (r.logo as string) ?? null, group: (r.grp as string) ?? null, hidden: !!r.hidden }));

export const setMaxConn = (d: DatabaseSync, id: number, n: number) => { d.prepare("UPDATE live_sources SET max_conn = ? WHERE id = ?").run(Math.max(1, Math.trunc(n)), id); };

/** Server-side only: everything needed to reach a provider, including credentials. Never serialise this to a client. */
export interface SourceSecret { id: number; type: LiveType; url: string; username: string | null; password: string | null; maxConn: number | null; epgUrl: string | null; content: string | null }
export const sourceSecret = (d: DatabaseSync, id: number): SourceSecret | undefined => {
  const r = d.prepare("SELECT * FROM live_sources WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return r && { id: r.id as number, type: r.type as LiveType, url: r.url as string, username: r.username as string | null, password: r.password as string | null, maxConn: r.max_conn as number | null, epgUrl: r.epg_url as string | null, content: r.content as string | null };
};

export interface EpgRow { epg_id: string; start: number; stop: number; title: string; desc: string }
/** Replace a source's guide with the given programmes, keeping only channels the source has and a window around `now`. */
export function replaceEpg(d: DatabaseSync, sourceId: number, progs: Iterable<{ channel: string; start: number; stop: number; title: string; desc: string }>, now = Date.now()): number {
  const known = new Set((d.prepare("SELECT DISTINCT epg_id FROM live_channels WHERE source_id = ? AND epg_id IS NOT NULL").all(sourceId) as { epg_id: string }[]).map((r) => r.epg_id));
  const from = now - 3 * 3_600_000, to = now + 48 * 3_600_000;
  d.exec("BEGIN");
  try {
    d.prepare("DELETE FROM live_epg WHERE source_id = ?").run(sourceId);
    const ins = d.prepare("INSERT OR IGNORE INTO live_epg (source_id, epg_id, start, stop, title, descr) VALUES (?, ?, ?, ?, ?, ?)");
    for (const p of progs) if (known.has(p.channel) && p.stop > from && p.start < to) ins.run(sourceId, p.channel, p.start, p.stop, p.title, p.desc);
    d.exec("COMMIT");
  } catch (e) { d.exec("ROLLBACK"); throw e; }
  return (d.prepare("SELECT count(*) n FROM live_epg WHERE source_id = ?").get(sourceId) as { n: number }).n;
}

/** Edit a channel: name, number, hidden. */
export function updateChannel(d: DatabaseSync, id: number, b: Record<string, unknown>): LiveChannelRow | undefined {
  const cur = d.prepare("SELECT * FROM live_channels WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!cur) return undefined;
  d.prepare("UPDATE live_channels SET name = ?, number = ?, hidden = ? WHERE id = ?").run(
    typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 120) : (cur.name as string), Number(b.number) > 0 ? Math.trunc(Number(b.number)) : (cur.number as number), (b.hidden ?? !!cur.hidden) ? 1 : 0, id);
  return liveChannels(d, true).find((c) => c.id === id);
}

export const markRefreshed = (d: DatabaseSync, id: number, now = Date.now()) => { d.prepare("UPDATE live_sources SET refreshed_at = ? WHERE id = ?").run(now, id); };

export interface LiveSlot { start: number; stop: number; title: string; desc: string }
export interface LiveGuideRow { id: number; number: number; label: string; name: string; logo: string | null; group: string | null; slots: LiveSlot[] }
export interface LiveGuide { total: number; groups: string[]; channels: LiveGuideRow[] }
export interface GuideQuery { at: number; windowMs: number; group?: string; q?: string; ids?: number[]; radio?: "only" | "no"; offset?: number; limit?: number }

/** What viewers see: visible channels of enabled sources (optionally one group, a name search, or a list of ids) with their programmes in the window. */
export function liveGuide(d: DatabaseSync, o: GuideQuery): LiveGuide {
  const where = ["s.enabled = 1", "c.hidden = 0"], args: (string | number)[] = [];
  if (o.group) { where.push("c.grp = ?"); args.push(o.group); }
  if (o.radio) where.push(`COALESCE(c.grp, '') ${o.radio === "only" ? "" : "NOT "}LIKE 'Radio%'`);
  if (o.q) { where.push("instr(lower(c.name), lower(?)) > 0"); args.push(o.q.slice(0, 60)); }
  if (o.ids) where.push(`c.id IN (${o.ids.filter(Number.isInteger).join(",") || "NULL"})`);
  const from = `FROM live_channels c JOIN live_sources s ON s.id = c.source_id WHERE ${where.join(" AND ")}`;
  const total = (d.prepare(`SELECT count(*) n ${from}`).get(...args) as { n: number }).n;
  const groups = (d.prepare(`SELECT DISTINCT c.grp g FROM live_channels c JOIN live_sources s ON s.id = c.source_id WHERE s.enabled = 1 AND c.hidden = 0 AND c.grp IS NOT NULL${o.radio === "no" ? " AND c.grp NOT LIKE 'Radio%'" : ""} ORDER BY c.grp`).all() as { g: string }[]).map((r) => r.g);
  const rows = d.prepare(`SELECT c.id, c.number, CASE WHEN s.type = 'hdhomerun' THEN c.ref ELSE CAST(c.number AS TEXT) END label, c.name, c.logo, c.grp ${from} ORDER BY c.number, c.id LIMIT ? OFFSET ?`).all(...args, Math.min(500, Math.max(1, o.limit ?? 200)), Math.max(0, o.offset ?? 0)) as { id: number; number: number; label: string; name: string; logo: string | null; grp: string | null }[];
  const channels: LiveGuideRow[] = rows.map((r) => ({ id: r.id, number: r.number, label: r.label, name: r.name, logo: r.logo, group: r.grp, slots: [] }));
  if (channels.length) {
    const by = new Map(channels.map((c) => [c.id, c]));
    const ev = d.prepare(`SELECT c.id cid, e.start, e.stop, e.title, e.descr FROM live_channels c JOIN live_epg e ON e.source_id = c.source_id AND e.epg_id = c.epg_id
      WHERE c.id IN (${channels.map((c) => c.id).join(",")}) AND e.stop > ? AND e.start < ? ORDER BY e.start`).all(o.at, o.at + o.windowMs) as { cid: number; start: number; stop: number; title: string; descr: string }[];
    for (const e of ev) by.get(e.cid)!.slots.push({ start: e.start, stop: e.stop, title: e.title, desc: e.descr });
  }
  return { total, groups, channels };
}
