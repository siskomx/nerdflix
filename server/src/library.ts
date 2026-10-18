import { applyEdits, initEdits } from "./edits.js";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, statSync } from "node:fs";
import { join, extname, basename, sep } from "node:path";
import { parseName } from "./logic/filename.js";
import { normalizeTitle } from "./logic/title.js";
import { titleSimilarity } from "./logic/fuzzy.js";
import { getUpNext } from "./logic/upnext.js";

const KINDS: Record<string, "video" | "audio"> = {
  ".mkv": "video", ".mp4": "video", ".m4v": "video", ".avi": "video", ".webm": "video", ".mov": "video", ".ts": "video", ".m2ts": "video", ".mts": "video",
  ".flac": "audio", ".mp3": "audio", ".m4a": "audio", ".wav": "audio", ".ogg": "audio", ".opus": "audio", ".aac": "audio", ".m4b": "audio",
};

export function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  // Pre-profile databases: set the old tables aside (the primary key changes); their rows are copied back onto the admin profile below.
  for (const t of ["progress", "watchlist"]) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[];
    if (cols.length && !cols.some((c) => c.name === "profile_id")) db.exec(`ALTER TABLE ${t} RENAME TO ${t}_old`);
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 10000; -- the scan worker writes through its own connection
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS media (
      id INTEGER PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      size INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS markers (
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('intro','credits')),
      start REAL NOT NULL,
      end REAL NOT NULL CHECK (end > start),
      PRIMARY KEY (media_id, kind)
    );
    -- Profile 1 is the admin profile. Resume positions and the watchlist are per profile.
    CREATE TABLE IF NOT EXISTS profiles (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      kids INTEGER NOT NULL DEFAULT 0,
      max_rating TEXT,
      libraries TEXT,
      created_at INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO profiles (id, name, created_at) VALUES (1, 'Admin', 0);
    CREATE TABLE IF NOT EXISTS progress (
      profile_id INTEGER NOT NULL DEFAULT 1 REFERENCES profiles(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      pos REAL NOT NULL,
      duration REAL NOT NULL,
      watched INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL,
      PRIMARY KEY (profile_id, media_id)
    );
    CREATE TABLE IF NOT EXISTS watchlist (
      profile_id INTEGER NOT NULL DEFAULT 1 REFERENCES profiles(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      added INTEGER NOT NULL,
      PRIMARY KEY (profile_id, media_id)
    );
    CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    -- Favourite TV channels per profile: key is "t<id>" (library channel) or "l<id>" (live channel), as the web client names them.
    CREATE TABLE IF NOT EXISTS channel_favs (
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      k TEXT NOT NULL,
      PRIMARY KEY (profile_id, k)
    );
    -- Linear channels: source is JSON ({type: movies|shows|genre|show, value?}); the programme is computed from the clock (logic/channel.ts).
    CREATE TABLE IF NOT EXISTS channels (
      id INTEGER PRIMARY KEY,
      number INTEGER NOT NULL,
      name TEXT NOT NULL,
      source TEXT NOT NULL UNIQUE,
      epoch INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0
    );
    -- Live TV providers (G1). Credentials stay in these rows only; the API never returns them and clients never see provider URLs.
    CREATE TABLE IF NOT EXISTS live_sources (
      id INTEGER PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('hdhomerun','xtream','m3u')),
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      username TEXT,
      password TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      max_conn INTEGER,
      epg_url TEXT,
      content TEXT,
      refreshed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS live_channels (
      id INTEGER PRIMARY KEY,
      source_id INTEGER NOT NULL REFERENCES live_sources(id) ON DELETE CASCADE,
      number INTEGER NOT NULL,
      name TEXT NOT NULL,
      logo TEXT,
      grp TEXT,
      ref TEXT NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      epg_id TEXT,
      stream_url TEXT,
      UNIQUE (source_id, ref)
    );
    -- Programme guide for live channels, joined to live_channels by (source_id, epg_id); trimmed to a window on every import.
    CREATE TABLE IF NOT EXISTS live_epg (
      source_id INTEGER NOT NULL REFERENCES live_sources(id) ON DELETE CASCADE,
      epg_id TEXT NOT NULL,
      start INTEGER NOT NULL,
      stop INTEGER NOT NULL,
      title TEXT NOT NULL,
      descr TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (source_id, epg_id, start)
    );
    -- Manual TMDB matches by group key (kind|show_key|year) so rescans and newly added episodes keep them.
    CREATE TABLE IF NOT EXISTS match_overrides (k TEXT PRIMARY KEY, tmdb_id INTEGER NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS media_fts USING fts5(key, tokenize = 'trigram');
  `);
  for (const t of ["progress", "watchlist"]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(`${t}_old`)) {
      db.exec(`INSERT OR IGNORE INTO ${t} (media_id, ${t === "progress" ? "pos, duration, watched, updated" : "added"}) SELECT media_id, ${t === "progress" ? "pos, duration, watched, updated" : "added"} FROM ${t}_old; DROP TABLE ${t}_old`);
    }
  }
  // ponytail: add-column migrations by name; swap for a versioned migrator if the schema keeps growing.
  const have = new Set((db.prepare("PRAGMA table_info(media)").all() as { name: string }[]).map((c) => c.name));
  for (const [col, ddl] of [
    ["year", "INTEGER"], ["season", "INTEGER"], ["episode", "INTEGER"], ["show_key", "TEXT"],
    ["tmdb_id", "INTEGER"], ["poster", "TEXT"], ["backdrop", "TEXT"], ["overview", "TEXT"], ["tagline", "TEXT"],
    ["rating", "REAL"], ["votes", "INTEGER"], ["language", "TEXT"], ["certification", "TEXT"], ["collection", "TEXT"],
    ["genres", "TEXT"], ["meta", "TEXT"], ["lib_type", "TEXT"], ["taken", "INTEGER"],
    ["probed", "INTEGER NOT NULL DEFAULT 0"], ["duration", "REAL"], ["width", "INTEGER"], ["height", "INTEGER"],
    ["vcodec", "TEXT"], ["acodec", "TEXT"], ["container", "TEXT"], ["streams", "TEXT"],
    ["artist", "TEXT"], ["album", "TEXT"], ["track", "INTEGER"], ["gain", "REAL"], ["gain_src", "TEXT"],
    ["added_at", "INTEGER NOT NULL DEFAULT 0"], ["missing", "INTEGER NOT NULL DEFAULT 0"], ["partial", "INTEGER NOT NULL DEFAULT -1"],
  ] as const)
    if (!have.has(col)) db.exec(`ALTER TABLE media ADD COLUMN ${col} ${ddl}`);
  for (const [t, col, ddl] of [["live_sources", "max_conn", "INTEGER"], ["live_sources", "epg_url", "TEXT"], ["live_sources", "content", "TEXT"], ["live_sources", "refreshed_at", "INTEGER"], ["live_channels", "epg_id", "TEXT"], ["live_channels", "stream_url", "TEXT"], ["profiles", "avatar", "TEXT"], ["profiles", "pin", "TEXT"], ["profiles", "max_streams", "INTEGER"], ["profiles", "max_height", "INTEGER"], ["profiles", "hours_from", "INTEGER"], ["profiles", "hours_to", "INTEGER"]] as const) {
    if (!(db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).some((c) => c.name === col)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${col} ${ddl}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS media_show ON media(show_key, season, episode)");
  initEdits(db);
  return db;
}

/**
 * Walk `root` and upsert media. Files that vanished are soft-deleted (missing=1) so watch history survives;
 * if the root is unreadable or suddenly empty (offline share) nothing is changed and an error is thrown.
 */
export function scan(root: string, d: DatabaseSync, now: number = Date.now(), only?: "video" | "audio"): number {
  const upsert = d.prepare(
    `INSERT INTO media (path, title, kind, size, year, season, episode, show_key, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET title=excluded.title, size=excluded.size, year=excluded.year,
       season=excluded.season, episode=excluded.episode, show_key=excluded.show_key, missing=0`,
  );
  const idOf = d.prepare("SELECT id FROM media WHERE path = ?");
  const ftsDel = d.prepare("DELETE FROM media_fts WHERE rowid = ?");
  const ftsIns = d.prepare("INSERT INTO media_fts (rowid, key) VALUES (?, ?)");
  const pre = root.endsWith(sep) ? root : root + sep; // so /media/Movies does not own /media/Movies2
  const had = (d.prepare("SELECT count(*) c FROM media WHERE missing = 0 AND substr(path, 1, ?) = ?").get(pre.length, pre) as { c: number }).c;

  const entries = readdirSync(root, { recursive: true, withFileTypes: true }); // throws if the share is offline
  const files = entries.filter((e) => e.isFile() && KINDS[extname(e.name).toLowerCase()] && (!only || KINDS[extname(e.name).toLowerCase()] === only));
  if (files.length === 0 && had > 0) throw new Error(`library root ${root} looks empty or offline; keeping existing library`);

  const sizes = files.map((e) => statSync(join(e.parentPath, e.name)).size); // before BEGIN: slow shares must not hold the write lock
  let n = 0;
  d.exec("BEGIN");
  try {
    d.prepare("UPDATE media SET missing = 1 WHERE substr(path, 1, ?) = ?").run(pre.length, pre);
    for (const [i, e] of files.entries()) {
      const ext = extname(e.name);
      const kind = KINDS[ext.toLowerCase()];
      const path = join(e.parentPath, e.name);
      const base = basename(e.name, ext);
      const p = kind === "video" ? parseName(base) : { title: base };
      const title = p.title || base;
      const key = normalizeTitle(title);
      const q = p as { year?: number; season?: number; episode?: number };
      upsert.run(path, title, kind, sizes[i], q.year ?? null, q.season ?? null, q.episode ?? null, key, now);
      const id = (idOf.get(path) as { id: number }).id;
      ftsDel.run(id);
      ftsIns.run(id, key);
      n++;
    }
    applyEdits(d);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  return n;
}

export type IssueKind = "offline" | "unreadable" | "partial" | "unmatched";
export interface Issue { id: number; kind: IssueKind; title: string; path: string }

/** Files that need attention: gone from disk, ffprobe could not read them, cut short (interrupted copy), or a video (or movie the metadata job gave up on) with no TMDB match. */
export function libraryIssues(d: DatabaseSync, limit = 500): Issue[] {
  return d.prepare(`
    SELECT id, title, path, CASE WHEN missing = 1 THEN 'offline' WHEN probed = 1 AND duration IS NULL THEN 'unreadable' WHEN partial = 1 THEN 'partial' ELSE 'unmatched' END AS kind
    FROM media
    WHERE missing = 1 OR (probed = 1 AND duration IS NULL) OR partial = 1 OR (kind = 'video' AND lib_type IS NULL AND (tmdb_id IS NULL OR (tmdb_id = 0 AND season IS NULL)))
    ORDER BY CASE WHEN missing = 1 THEN 0 WHEN probed = 1 AND duration IS NULL THEN 1 WHEN partial = 1 THEN 2 ELSE 3 END, title LIMIT ?`).all(limit) as unknown as Issue[];
}

export interface Row { id: number; title: string; kind: string; size: number; year: number | null; season: number | null; episode: number | null; poster: string | null }
const COLS = "id, title, kind, size, year, season, episode, poster";

/** Trigram FTS for >=3 chars; typo-tolerant fuzzy fallback when FTS finds nothing. */
export function search(q: string, d: DatabaseSync): Row[] {
  const key = normalizeTitle(q);
  if (!key) return [];
  if (key.length >= 3) {
    const hits = d.prepare(
      `SELECT ${COLS.split(", ").map((c) => "m." + c).join(", ")} FROM media_fts f JOIN media m ON m.id = f.rowid
       WHERE f.key MATCH ? AND m.missing = 0 AND m.lib_type IS NULL LIMIT 100`,
    ).all(`"${key.replaceAll('"', "")}"`) as unknown as Row[];
    if (hits.length) return hits;
  }
  // ponytail: O(n) scan of titles; fine for home libraries (tens of thousands), index if it ever shows up in profiles.
  const all = d.prepare(`SELECT ${COLS}, show_key FROM media WHERE missing = 0 AND lib_type IS NULL`).all() as unknown as (Row & { show_key: string })[];
  return all
    .map((r) => ({ r, s: titleSimilarity(key, r.show_key ?? "") }))
    .filter((x) => x.s >= 0.85)
    .sort((a, b) => b.s - a.s)
    .slice(0, 50)
    .map((x) => x.r);
}

/** Next episode of the same show (matched by normalized title), if any. */
export function nextFor(id: number, d: DatabaseSync): Row | undefined {
  const cur = d.prepare("SELECT show_key, season FROM media WHERE id = ?").get(id) as { show_key: string; season: number | null } | undefined;
  if (!cur || cur.season == null) return undefined;
  const eps = d.prepare("SELECT id, season, episode FROM media WHERE show_key = ? AND season IS NOT NULL AND episode IS NOT NULL AND missing = 0").all(cur.show_key) as { id: number; season: number; episode: number }[];
  const next = getUpNext(eps, id);
  return next && (d.prepare(`SELECT ${COLS} FROM media WHERE id = ?`).get(next.id) as unknown as Row);
}

export const getSetting = (d: DatabaseSync, k: string) => (d.prepare("SELECT v FROM settings WHERE k = ?").get(k) as { v: string } | undefined)?.v;
export const setSetting = (d: DatabaseSync, k: string, v: string) => void d.prepare("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
