import type { DatabaseSync } from "node:sqlite";
import { setSetting } from "./library.js";

const VERSION = 1;

/**
 * Everything that is not rebuildable from the media folder: preferences, watch progress, watchlist, markers, manual TMDB matches, library channels and
 * profiles with their restrictions, and paired devices (token hashes only, with their profile). Only the admin profile's progress and watchlist are included. Items are keyed by file path because row ids differ between databases.
 * The file contains device token hashes: treat it as sensitive.
 */
export function exportState(d: DatabaseSync) {
  const all = (sql: string) => d.prepare(sql).all() as Record<string, unknown>[];
  return {
    version: VERSION,
    exportedAt: new Date().toISOString(),
    settings: all("SELECT k, v FROM settings WHERE substr(k, 1, 5) = 'pref_'"),
    progress: all("SELECT m.path, p.pos, p.duration, p.watched, p.updated FROM progress p JOIN media m ON m.id = p.media_id WHERE p.profile_id = 1"),
    watchlist: all("SELECT m.path, w.added FROM watchlist w JOIN media m ON m.id = w.media_id WHERE w.profile_id = 1"),
    markers: all("SELECT m.path, k.kind, k.start, k.end FROM markers k JOIN media m ON m.id = k.media_id"),
    matchOverrides: all("SELECT k, tmdb_id FROM match_overrides"),
    bookProgress: all("SELECT b.path, p.loc, p.pct, p.updated FROM book_progress p JOIN books b ON b.id = p.book_id WHERE p.profile_id = 1"),
    // Live providers without their username/password (re-enter those after restoring); channel lists come back on refresh.
    liveSources: all("SELECT type, name, url, epg_url, content, enabled, max_conn FROM live_sources ORDER BY id"),
    channels: all("SELECT number, name, source, epoch, hidden FROM channels ORDER BY id"),
    profiles: all("SELECT name, kids, max_rating, libraries, created_at FROM profiles WHERE id <> 1"),
    devices: all("SELECT d.name, d.token_hash, d.created_at, d.last_seen, p.name AS profile FROM devices d JOIN profiles p ON p.id = d.profile_id"),
  };
}

type State = ReturnType<typeof exportState>;
const isArr = (x: unknown): x is Record<string, unknown>[] => Array.isArray(x) && x.every((r) => r && typeof r === "object");

/** Restore a backup. Entries whose file is not in this library are skipped and counted. Returns counts, or an error string. */
export function importState(d: DatabaseSync, s: unknown): Record<string, number> | string {
  const st = s as Partial<State> | null;
  if (!st || typeof st !== "object" || st.version !== VERSION) return "not a backup file this version understands";
  for (const k of ["settings", "progress", "watchlist", "markers", "matchOverrides", "devices"] as const) if (!isArr(st[k])) return `bad ${k}`;
  const idOf = d.prepare("SELECT id FROM media WHERE path = ?");
  const media = (p: unknown) => (typeof p === "string" ? (idOf.get(p) as { id: number } | undefined)?.id : undefined);
  const chans = Array.isArray(st.channels) ? st.channels : [];
  const profs = Array.isArray(st.profiles) ? st.profiles : []; // absent in older backups
  const books = Array.isArray(st.bookProgress) ? st.bookProgress : [], sources = Array.isArray(st.liveSources) ? st.liveSources : [];
  const n = { bookProgress: 0, liveSources: 0, channels: 0, profiles: 0, settings: 0, progress: 0, watchlist: 0, markers: 0, matchOverrides: 0, devices: 0, skipped: 0 };
  d.exec("BEGIN");
  try {
    for (const r of st.settings!) if (typeof r.k === "string" && r.k.startsWith("pref_") && typeof r.v === "string") { setSetting(d, r.k, r.v); n.settings++; }
    const prog = d.prepare("INSERT INTO progress (profile_id, media_id, pos, duration, watched, updated) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT(profile_id, media_id) DO UPDATE SET pos=excluded.pos, duration=excluded.duration, watched=excluded.watched, updated=excluded.updated");
    for (const r of st.progress!) { const id = media(r.path); if (id == null) n.skipped++; else { prog.run(id, Number(r.pos), Number(r.duration), r.watched ? 1 : 0, Number(r.updated)); n.progress++; } }
    const wl = d.prepare("INSERT OR REPLACE INTO watchlist (profile_id, media_id, added) VALUES (1, ?, ?)");
    for (const r of st.watchlist!) { const id = media(r.path); if (id == null) n.skipped++; else { wl.run(id, Number(r.added)); n.watchlist++; } }
    const mk = d.prepare("INSERT OR REPLACE INTO markers (media_id, kind, start, end) VALUES (?, ?, ?, ?)");
    for (const r of st.markers!) { const id = media(r.path); if (id == null || (r.kind !== "intro" && r.kind !== "credits") || !(Number(r.end) > Number(r.start))) n.skipped++; else { mk.run(id, r.kind, Number(r.start), Number(r.end)); n.markers++; } }
    const ov = d.prepare("INSERT OR REPLACE INTO match_overrides (k, tmdb_id) VALUES (?, ?)");
    for (const r of st.matchOverrides!) if (typeof r.k === "string" && Number.isInteger(r.tmdb_id)) { ov.run(r.k, r.tmdb_id as number); n.matchOverrides++; }
    const bookId = d.prepare("SELECT id FROM books WHERE path = ?"), bp = d.prepare("INSERT OR REPLACE INTO book_progress (profile_id, book_id, loc, pct, updated) VALUES (1, ?, ?, ?, ?)");
    for (const r of books) { const b = typeof r.path === "string" ? (bookId.get(r.path) as { id: number } | undefined) : undefined; if (!b || typeof r.loc !== "string") n.skipped++; else { bp.run(b.id, r.loc, Number(r.pct) || 0, Number(r.updated) || 0); n.bookProgress++; } }
    const haveSrc = d.prepare("SELECT 1 FROM live_sources WHERE type = ? AND url = ?"), addSrc = d.prepare("INSERT INTO live_sources (type, name, url, epg_url, content, enabled, max_conn) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const r of sources) if (["hdhomerun", "xtream", "m3u"].includes(String(r.type)) && typeof r.url === "string" && typeof r.name === "string" && !haveSrc.get(r.type as string, r.url)) {
      addSrc.run(r.type as string, r.name, r.url, (r.epg_url as string | null) ?? null, (r.content as string | null) ?? null, r.enabled === 0 ? 0 : 1, r.max_conn == null ? null : Number(r.max_conn)); n.liveSources++;
    }
    const ch = d.prepare("INSERT OR IGNORE INTO channels (number, name, source, epoch, hidden) VALUES (?, ?, ?, ?, ?)");
    for (const r of chans) if (typeof r.name === "string" && typeof r.source === "string") { ch.run(Number(r.number) || 0, r.name, r.source, Number(r.epoch) || 0, r.hidden ? 1 : 0); n.channels++; }
    // Profiles are matched by name (ids differ between databases); a device whose profile is unknown lands on the admin profile.
    const profId = d.prepare("SELECT id FROM profiles WHERE name = ?"), addProf = d.prepare("INSERT INTO profiles (name, kids, max_rating, libraries, created_at) VALUES (?, ?, ?, ?, ?)");
    const ids = new Map<string, number>([["Admin", 1]]);
    for (const r of profs) {
      if (typeof r.name !== "string" || ids.has(r.name)) continue;
      const have = profId.get(r.name) as { id: number } | undefined;
      if (have) ids.set(r.name, have.id);
      else { ids.set(r.name, Number(addProf.run(r.name, r.kids ? 1 : 0, (r.max_rating as string | null) ?? null, (r.libraries as string | null) ?? null, Number(r.created_at) || 0).lastInsertRowid)); n.profiles++; }
    }
    const dev = d.prepare("INSERT OR IGNORE INTO devices (name, token_hash, created_at, last_seen, profile_id) VALUES (?, ?, ?, ?, ?)");
    for (const r of st.devices!) if (typeof r.name === "string" && typeof r.token_hash === "string") { dev.run(r.name, r.token_hash, Number(r.created_at) || 0, r.last_seen == null ? null : Number(r.last_seen), ids.get(String(r.profile)) ?? 1); n.devices++; }
    d.exec("COMMIT");
  } catch (e) { d.exec("ROLLBACK"); throw e; }
  return n;
}
