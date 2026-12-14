import type { DatabaseSync } from "node:sqlite";
import { statfsSync } from "node:fs";
import { hiddenFrom, inCategory } from "./libraries.js";
import { isResumable, isWatched } from "./logic/progress.js";
import { OPEN, visibleSql, type Restrictions } from "./logic/profile.js";
import { similarTo } from "./logic/similar.js";
import type { Meta } from "./logic/tmdb.js";
import type { Track } from "./logic/probe.js";

type Row = Record<string, unknown>;

export interface Item {
  id: number;
  type: "movie" | "episode" | "track";
  title: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  poster: string | null;
  backdrop: string | null;
  overview: string | null;
  duration: number | null;
  rating: number | null;
  genres: string[];
  certification: string | null;
  language: string | null;
  resolution: string | null;
  artist: string | null;
  album: string | null;
  track: number | null;
  progress?: { pos: number; duration: number; watched: boolean; resumable: boolean };
  watchlist: boolean;
  nextUp?: boolean;
  tmdbId?: number;
}

const ITEM_SQL = `m.id, m.title, m.kind, m.year, m.season, m.episode, m.poster, m.backdrop, m.overview, m.duration,
  m.rating, m.genres, m.certification, m.tmdb_id, m.language, m.width, m.height, m.show_key, m.artist, m.album, m.track, m.added_at,
  p.pos AS pos, p.duration AS pdur, p.watched AS watched, p.updated AS pupdated, (w.media_id IS NOT NULL) AS wl`;
/** Profile-scoped joins: resume positions and the watchlist belong to one profile. `pid` is always an integer, so it is safe to inline. */
const from = (pid: number) => `FROM media m LEFT JOIN progress p ON p.media_id = m.id AND p.profile_id = ${pid | 0} LEFT JOIN watchlist w ON w.media_id = m.id AND w.profile_id = ${pid | 0}`;

export function resolutionOf(width: number | null, height: number | null): string | null {
  if (!width && !height) return null;
  if ((width ?? 0) >= 3000 || (height ?? 0) >= 2000) return "2160p";
  if ((width ?? 0) >= 1800 || (height ?? 0) >= 1000) return "1080p";
  if ((width ?? 0) >= 1200 || (height ?? 0) >= 700) return "720p";
  return "SD";
}

const json = <T>(s: unknown, fallback: T): T => {
  try { return typeof s === "string" ? (JSON.parse(s) as T) : fallback; } catch { return fallback; }
};

export function itemOf(r: Row): Item {
  const duration = (r.duration as number | null) ?? (r.pdur as number | null) ?? null;
  const hasProgress = r.pos != null;
  return {
    id: r.id as number,
    type: r.kind === "audio" ? "track" : r.season != null ? "episode" : "movie",
    title: r.title as string,
    year: (r.year as number | null) ?? null,
    season: (r.season as number | null) ?? null,
    episode: (r.episode as number | null) ?? null,
    poster: (r.poster as string | null) ?? null,
    backdrop: (r.backdrop as string | null) ?? null,
    overview: (r.overview as string | null) ?? null,
    duration,
    rating: (r.rating as number | null) ?? null,
    genres: json<string[]>(r.genres, []),
    certification: (r.certification as string | null) ?? null,
    language: (r.language as string | null) ?? null,
    resolution: resolutionOf((r.width as number | null) ?? null, (r.height as number | null) ?? null),
    artist: (r.artist as string | null) ?? null,
    album: (r.album as string | null) ?? null,
    track: (r.track as number | null) ?? null,
    ...(typeof r.tmdb_id === "number" && r.tmdb_id > 0 ? { tmdbId: r.tmdb_id } : {}),
    ...(hasProgress ? { progress: { pos: r.pos as number, duration: r.pdur as number, watched: !!r.watched, resumable: isResumable(r.pos as number, r.pdur as number) } } : {}),
    watchlist: !!r.wl,
  };
}

/** Restrictions of a profile (unknown id = open). */
export function restrictionsOf(d: DatabaseSync, pid: number): Restrictions {
  const r = d.prepare("SELECT kids, max_rating, libraries FROM profiles WHERE id = ?").get(pid) as { kids: number; max_rating: string | null; libraries: string | null } | undefined;
  if (!r) return OPEN;
  return { kids: !!r.kids, maxRating: r.max_rating, types: json<Restrictions["types"]>(r.libraries, null), hide: hiddenFrom(d, "m.path", pid) };
}
/** Profile limits plus "not in a music-video / home-video library" (those have their own pages). */
export const vis = (d: DatabaseSync, pid: number) => visibleSql(restrictionsOf(d, pid)) + " AND m.lib_type IS NULL";

const all = (d: DatabaseSync, sql: string, ...p: (string | number)[]) => d.prepare(sql).all(...p) as Row[];

// ---- progress & watchlist --------------------------------------------------------------------

const mediaVisible = (d: DatabaseSync, id: number, pid: number) =>
  Boolean(d.prepare("SELECT 1 FROM media m WHERE m.id = ?" + visibleSql(restrictionsOf(d, pid))).get(id));

export function saveProgress(d: DatabaseSync, id: number, pos: number, duration: number, now = Date.now(), pid = 1): boolean {
  if (!mediaVisible(d, id, pid)) return false;
  d.prepare(
    `INSERT INTO progress (profile_id, media_id, pos, duration, watched, updated) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(profile_id, media_id) DO UPDATE SET pos = excluded.pos, duration = excluded.duration, watched = excluded.watched, updated = excluded.updated`,
  ).run(pid, id, pos, duration, isWatched(pos, duration) ? 1 : 0, now);
  return true;
}

/** Manual "mark watched / unwatched". Unwatched forgets the position entirely. */
export function setWatched(d: DatabaseSync, id: number, watched: boolean, now = Date.now(), pid = 1): boolean {
  const m = d.prepare("SELECT m.duration FROM media m WHERE m.id = ?" + visibleSql(restrictionsOf(d, pid))).get(id) as { duration: number | null } | undefined;
  if (!m) return false;
  if (!watched) { d.prepare("DELETE FROM progress WHERE profile_id = ? AND media_id = ?").run(pid, id); return true; }
  const dur = m.duration ?? 1;
  d.prepare(
    `INSERT INTO progress (profile_id, media_id, pos, duration, watched, updated) VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(profile_id, media_id) DO UPDATE SET pos = excluded.pos, duration = excluded.duration, watched = 1, updated = excluded.updated`,
  ).run(pid, id, dur, dur, now);
  return true;
}

export function setWatchlist(d: DatabaseSync, id: number, on: boolean, now = Date.now(), pid = 1): boolean {
  if (!mediaVisible(d, id, pid)) return false;
  if (on) d.prepare("INSERT OR IGNORE INTO watchlist (profile_id, media_id, added) VALUES (?, ?, ?)").run(pid, id, now);
  else d.prepare("DELETE FROM watchlist WHERE profile_id = ? AND media_id = ?").run(pid, id);
  return true;
}

export const watchlistItems = (d: DatabaseSync, pid = 1): Item[] =>
  all(d, `SELECT ${ITEM_SQL} ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND w.media_id IS NOT NULL ORDER BY w.added DESC`).map(itemOf);

export const historyItems = (d: DatabaseSync, limit = 20, pid = 1): Item[] =>
  all(d, `SELECT ${ITEM_SQL} ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND p.media_id IS NOT NULL ORDER BY p.updated DESC LIMIT ?`, limit).map(itemOf);

/** In-progress items plus, per show, the episode after the last finished one ("next up"), newest activity first. */
export function continueWatching(d: DatabaseSync, limit = 20, pid = 1): Item[] {
  const inProgress = all(d, `SELECT ${ITEM_SQL} ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND p.watched = 0 AND p.pos >= 10 ORDER BY p.updated DESC LIMIT ?`, limit);
  const out: { item: Item; at: number }[] = inProgress.map((r) => ({ item: itemOf(r), at: r.pupdated as number }));
  const shows = new Set(out.filter((o) => o.item.type === "episode").map((o) => (inProgress.find((r) => r.id === o.item.id)!.show_key as string)));

  // Most recently finished episode per show -> its successor, unless the show already has an in-progress entry.
  const finished = all(d, `SELECT m.show_key, m.season, m.episode, p.updated AS u FROM media m JOIN progress p ON p.media_id = m.id AND p.profile_id = ${pid | 0}
    WHERE m.missing = 0${vis(d, pid)} AND m.season IS NOT NULL AND p.watched = 1 ORDER BY p.updated DESC`);
  const done = new Set<string>();
  for (const f of finished) {
    const key = f.show_key as string;
    if (done.has(key) || shows.has(key)) continue;
    done.add(key);
    const next = all(d, `SELECT ${ITEM_SQL} ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND m.show_key = ? AND m.season IS NOT NULL
      AND (m.season > ? OR (m.season = ? AND m.episode > ?)) AND (p.watched IS NULL OR p.watched = 0)
      ORDER BY m.season, m.episode LIMIT 1`, key, f.season as number, f.season as number, f.episode as number)[0];
    if (next && !(next.pos != null && (next.pos as number) >= 10)) out.push({ item: { ...itemOf(next), nextUp: true }, at: f.u as number });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit).map((o) => o.item);
}

// ---- movies list / facets ----------------------------------------------------------------------

export interface MovieQuery {
  genre?: string; decade?: number; minRating?: number; language?: string; certification?: string; studio?: string;
  resolution?: string[]; watched?: "all" | "watched" | "unwatched";
  sort?: "shuffle" | "popular" | "quality" | "newest" | "oldest" | "az";
  group?: "genre" | "collection" | "decade" | "rating";
  seed?: number; cat?: number;
}

const BAND: Record<string, string> = {
  "2160p": "(m.width >= 3000 OR m.height >= 2000)",
  "1080p": "((m.width >= 1800 OR m.height >= 1000) AND NOT (m.width >= 3000 OR m.height >= 2000))",
  "720p": "((m.width >= 1200 OR m.height >= 700) AND NOT (m.width >= 1800 OR m.height >= 1000))",
};
const SORT: Record<string, string> = {
  popular: "m.votes DESC, m.show_key",
  quality: "(COALESCE(m.width, 0) * COALESCE(m.height, 0)) DESC, m.size DESC",
  newest: "m.year DESC, m.show_key",
  oldest: "m.year ASC, m.show_key",
  az: "m.show_key",
};
const safe = (s: string) => !/["\\%_]/.test(s); // values are interpolated into LIKE patterns over JSON text

export function listMovies(d: DatabaseSync, q: MovieQuery = {}, pid = 1): { items: Item[]; groups?: { name: string; items: Item[] }[] } {
  const where = [`m.missing = 0${vis(d, pid)}${inCategory("m.path", q.cat)}`, "m.kind = 'video'", "m.season IS NULL",
    // Two files of one film (say 720p and 4K) are one card; the details page lists the versions.
    // The copy is picked among the ones this profile may see, so a title never vanishes because its lowest-id file is hidden from it.
    `m.id = (SELECT MIN(m2.id) FROM media m2 WHERE m2.title = m.title AND COALESCE(m2.year, 0) = COALESCE(m.year, 0) AND m2.kind = 'video' AND m2.season IS NULL AND m2.missing = 0${vis(d, pid).replace(/(?<![\w/.])m\.(?=(path|kind|season|certification|lib_type|id)\b)/g, "m2.")})`];
  const args: (string | number)[] = [];
  if (q.genre && safe(q.genre)) { where.push("m.genres LIKE ?"); args.push(`%"${q.genre}"%`); }
  if (q.decade) { where.push("m.year BETWEEN ? AND ?"); args.push(q.decade, q.decade + 9); }
  if (q.minRating) { where.push("m.rating >= ?"); args.push(q.minRating); }
  if (q.language) { where.push("m.language = ?"); args.push(q.language); }
  if (q.certification) { where.push("m.certification = ?"); args.push(q.certification); }
  if (q.studio && safe(q.studio)) { where.push("m.meta LIKE ?"); args.push(`%"name":"${q.studio}"%`); }
  const bands = (q.resolution ?? []).map((r) => BAND[r]).filter(Boolean);
  if (bands.length) where.push(`(${bands.join(" OR ")})`);
  if (q.watched === "watched") where.push("p.watched = 1");
  if (q.watched === "unwatched") where.push("(p.watched IS NULL OR p.watched = 0)");

  const seed = Math.trunc(q.seed ?? 0);
  const order = q.sort === "shuffle" ? `((m.id * 2654435761 + ${seed}) % 1000003)` : SORT[q.sort ?? "az"] ?? SORT.az;
  const items = all(d, `SELECT ${ITEM_SQL}, m.meta AS meta ${from(pid)} WHERE ${where.join(" AND ")} ORDER BY ${order}`, ...args);
  const out = items.map((r) => ({ it: itemOf(r), r }));
  if (!q.group) return { items: out.map((x) => x.it) };

  const buckets = new Map<string, Item[]>();
  for (const { it, r } of out) {
    const name = q.group === "genre" ? it.genres[0] ?? "Other"
      : q.group === "collection" ? json<Meta | null>(r.meta, null)?.collection ?? "Other"
      : q.group === "decade" ? (it.year ? `${Math.floor(it.year / 10) * 10}s` : "Unknown")
      : it.certification ?? "Unrated";
    (buckets.get(name) ?? buckets.set(name, []).get(name)!).push(it);
  }
  const names = [...buckets.keys()].sort((a, b) => (q.group === "decade" ? b.localeCompare(a) : a.localeCompare(b)));
  return { items: out.map((x) => x.it), groups: names.map((name) => ({ name, items: buckets.get(name)! })) };
}

export function movieFacets(d: DatabaseSync, pid = 1) {
  const rows = all(d, `SELECT genres, year, language, certification, width, height, meta FROM media m WHERE m.missing = 0${vis(d, pid)} AND m.kind = 'video' AND m.season IS NULL`);
  const genres = new Set<string>(), decades = new Set<number>(), languages = new Set<string>(), certs = new Set<string>(), res = new Set<string>();
  const studios = new Map<string, string | undefined>();
  for (const r of rows) {
    json<string[]>(r.genres, []).forEach((g) => genres.add(g));
    if (r.year) decades.add(Math.floor((r.year as number) / 10) * 10);
    if (r.language) languages.add(r.language as string);
    if (r.certification) certs.add(r.certification as string);
    const rr = resolutionOf((r.width as number | null) ?? null, (r.height as number | null) ?? null);
    if (rr && rr !== "SD") res.add(rr);
    for (const s of json<Meta | null>(r.meta, null)?.studios ?? []) if (!studios.has(s.name)) studios.set(s.name, s.logo);
  }
  return {
    genres: [...genres].sort(),
    decades: [...decades].sort((a, b) => b - a),
    languages: [...languages].sort(),
    certifications: [...certs].sort(),
    resolutions: ["2160p", "1080p", "720p"].filter((x) => res.has(x)),
    studios: [...studios].map(([name, logo]) => ({ name, logo })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// ---- shows ----------------------------------------------------------------------------------------

export interface ShowCard { key: string; title: string; poster: string | null; backdrop: string | null; year: number | null; episodes: number; seasons: number; watched: number; added: number; rating: number | null; genres: string[] }

export function listShows(d: DatabaseSync, pid = 1, cat?: number): ShowCard[] {
  return all(d, `SELECT m.show_key AS key, min(m.title) AS title, max(m.poster) AS poster, max(m.backdrop) AS backdrop, max(m.year) AS year,
      count(*) AS episodes, count(DISTINCT m.season) AS seasons, sum(CASE WHEN p.watched = 1 THEN 1 ELSE 0 END) AS watched,
      max(m.added_at) AS added, max(m.rating) AS rating, max(m.genres) AS genres
    FROM media m LEFT JOIN progress p ON p.media_id = m.id AND p.profile_id = ${pid | 0}
    WHERE m.missing = 0${vis(d, pid)}${inCategory("m.path", cat)} AND m.season IS NOT NULL GROUP BY m.show_key ORDER BY m.show_key`)
    .map((r) => ({ ...r, genres: json<string[]>(r.genres, []) }) as unknown as ShowCard);
}

export function showDetail(d: DatabaseSync, key: string, pid = 1) {
  const eps = all(d, `SELECT ${ITEM_SQL}, m.meta AS meta ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND m.show_key = ? AND m.season IS NOT NULL ORDER BY m.season, m.episode`, key);
  if (!eps.length) return undefined;
  const first = eps.find((e) => e.meta) ?? eps[0];
  const seasons = new Map<number, Item[]>();
  for (const e of eps) (seasons.get(e.season as number) ?? seasons.set(e.season as number, []).get(e.season as number)!).push(itemOf(e));
  return {
    key,
    title: first.title as string,
    poster: (first.poster as string | null) ?? null,
    backdrop: (first.backdrop as string | null) ?? null,
    overview: (first.overview as string | null) ?? null,
    genres: json<string[]>(first.genres, []),
    meta: json<Meta | null>(first.meta, null),
    seasons: [...seasons].map(([season, episodes]) => ({ season, episodes })),
  };
}

// ---- details ----------------------------------------------------------------------------------------

export function details(d: DatabaseSync, id: number, pid = 1) {
  const r = d.prepare(`SELECT m.*, p.pos AS pos, p.duration AS pdur, p.watched AS watched, p.updated AS pupdated, (w.media_id IS NOT NULL) AS wl ${from(pid)} WHERE m.id = ?${vis(d, pid)}`).get(id) as Row | undefined;
  if (!r) return undefined;
  const item = itemOf(r);
  const meta = json<Meta | null>(r.meta, null);
  const streams = json<{ audio: Track[]; subs: Track[] }>(r.streams, { audio: [], subs: [] });

  // "More like this", from the library itself (same type, shared genres / collection).
  const pool = all(d, `SELECT ${ITEM_SQL}, m.meta AS meta ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND m.kind = 'video' AND m.season ${item.type === "movie" ? "IS NULL" : "IS NOT NULL"}`)
    .map((x) => ({ ...itemOf(x), collection: json<Meta | null>(x.meta, null)?.collection ?? null }));
  const seenTitles = new Set<string>([item.title]); // other files of this title are "versions", not recommendations
  const similar = r.kind === "video"
    ? similarTo({ id: item.id, type: item.type, genres: item.genres, collection: meta?.collection, year: item.year, language: item.language }, pool, 60)
        .filter((c) => c.type !== "movie" || (!seenTitles.has(c.title) && !!seenTitles.add(c.title))).slice(0, 12)
        .map(({ collection: _c, ...rest }) => rest)
    : [];
  const versions = item.type === "movie"
    ? all(d, `SELECT ${ITEM_SQL}, m.size AS size ${from(pid)} WHERE m.title = ? AND COALESCE(m.year, 0) = COALESCE(?, 0) AND m.kind = 'video' AND m.season IS NULL AND m.missing = 0${vis(d, pid)} ORDER BY m.id`, item.title, item.year ?? 0)
        .map((x) => ({ id: x.id as number, resolution: itemOf(x).resolution, size: (x.size as number | null) ?? null }))
    : [];

  return {
    ...item,
    file: { path: r.path as string, size: r.size as number, container: (r.container as string | null) ?? null, vcodec: (r.vcodec as string | null) ?? null, acodec: (r.acodec as string | null) ?? null, width: (r.width as number | null) ?? null, height: (r.height as number | null) ?? null, addedAt: r.added_at as number },
    tmdbId: (r.tmdb_id as number | null) || null,
    tagline: (r.tagline as string | null) ?? null,
    votes: (r.votes as number | null) ?? null,
    meta,
    audio: streams.audio,
    subtitles: streams.subs,
    markers: all(d, "SELECT kind, start, end FROM markers WHERE media_id = ? ORDER BY start", id),
    similar,
    versions: versions.length > 1 ? versions : [],
  };
}

/** Music videos and home videos have their own pages: files in libraries of that type, minus the profile limits. A music video also names the matching song in the library, if there is one. */
export function sideVideos(d: DatabaseSync, type: "musicvideos" | "homevideos", pid = 1, cat?: number) {
  const song = d.prepare("SELECT id FROM media WHERE kind = 'audio' AND missing = 0 AND lower(artist) = lower(?) AND lower(title) = lower(?) LIMIT 1");
  return all(d, `SELECT ${ITEM_SQL} ${from(pid)} WHERE m.missing = 0 AND m.kind = 'video' AND m.lib_type = '${type}'${visibleSql(restrictionsOf(d, pid))}${inCategory("m.path", cat)}
      ORDER BY ${type === "homevideos" ? "coalesce(m.taken, m.added_at) DESC" : "lower(coalesce(m.artist, '')), lower(m.title)"}, m.id`).map((r) => {
    const it = itemOf(r), s = type === "musicvideos" && it.artist ? (song.get(it.artist, it.title) as { id: number } | undefined) : undefined;
    return { ...it, trackId: s?.id ?? null };
  });
}

/** "Because you watched X": library items like the profile's latest finished titles, skipping anything already watched. Local data only. */
export function becauseYouWatched(d: DatabaseSync, pid = 1, rows = 2): { because: string; items: Item[] }[] {
  const seeds = all(d, `SELECT ${ITEM_SQL}, m.meta AS meta ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND m.kind = 'video' AND p.watched = 1 ORDER BY p.updated DESC LIMIT 40`);
  const pool = all(d, `SELECT ${ITEM_SQL}, m.meta AS meta ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND m.kind = 'video' AND coalesce(p.watched, 0) = 0`)
    .map((x) => ({ ...itemOf(x), collection: json<Meta | null>(x.meta, null)?.collection ?? null }));
  const out: { because: string; items: Item[] }[] = [], used = new Set<string>(), shown = new Set<number>();
  for (const s of seeds) {
    const it = itemOf(s);
    if (used.has(it.title)) continue;
    used.add(it.title);
    const seen = new Set<string>([it.title]);
    const items = similarTo({ id: it.id, type: it.type, genres: it.genres, collection: json<Meta | null>(s.meta, null)?.collection, year: it.year, language: it.language }, pool, 40)
      .filter((c) => !shown.has(c.id) && (c.type !== "episode" || !seen.has(c.title) && !!seen.add(c.title)) && c.title !== it.title)
      .slice(0, 12).map(({ collection: _c, ...rest }) => rest);
    if (items.length < 3) continue;
    items.forEach((c) => shown.add(c.id));
    out.push({ because: it.title, items });
    if (out.length >= rows) break;
  }
  return out;
}

// ---- home -------------------------------------------------------------------------------------------

export function home(d: DatabaseSync, root: string, pid = 1) {
  const one = (sql: string) => d.prepare(sql).get() as Record<string, number | null>;
  const t = one(`SELECT count(*) AS items, coalesce(sum(m.duration), 0) AS dur, coalesce(sum(m.size), 0) AS bytes FROM media m WHERE m.missing = 0${vis(d, pid)}`);
  const movies = (one(`SELECT count(*) AS c FROM media m WHERE m.missing = 0${vis(d, pid)} AND m.kind = 'video' AND m.season IS NULL`).c ?? 0);
  const shows = (one(`SELECT count(DISTINCT m.show_key) AS c FROM media m WHERE m.missing = 0${vis(d, pid)} AND m.season IS NOT NULL`).c ?? 0);
  const music = (one(`SELECT count(*) AS c FROM media m WHERE m.missing = 0${vis(d, pid)} AND m.kind = 'audio'`).c ?? 0);
  const inProgress = (one(`SELECT count(*) AS c FROM progress p JOIN media m ON m.id = p.media_id WHERE p.profile_id = ${pid | 0} AND m.missing = 0${vis(d, pid)} AND p.watched = 0 AND p.pos >= 10`).c ?? 0);
  let disk: { free: number; total: number } | undefined;
  try { const s = statfsSync(root); disk = { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { /* offline root */ }
  const offline = (one(`SELECT count(*) AS c FROM media WHERE missing = 1`).c ?? 0);

  // Recently added: newest movies, and one entry per show (its newest episode).
  const recent = all(d, `SELECT ${ITEM_SQL} ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND m.kind = 'video' ORDER BY m.added_at DESC, m.id DESC LIMIT 60`).map(itemOf);
  const seen = new Set<string>();
  const recentlyAdded = recent.filter((i) => {
    if (i.type !== "episode") return true;
    const k = i.title.toLowerCase();
    return seen.has(k) ? false : (seen.add(k), true);
  }).slice(0, 20);

  return {
    stats: { items: t.items, durationSec: t.dur, bytes: t.bytes, movies, shows, music, inProgress, source: root, disk, missing: offline },
    continueWatching: continueWatching(d, 20, pid),
    because: becauseYouWatched(d, pid),
    recentlyAdded,
    movies: all(d, `SELECT ${ITEM_SQL} ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND m.kind = 'video' AND m.season IS NULL ORDER BY m.added_at DESC LIMIT 20`).map(itemOf),
    shows: listShows(d, pid).slice(0, 20),
    history: historyItems(d, 20, pid),
  };
}

// ---- music ------------------------------------------------------------------------------------------

export interface Album { key: string; album: string; artist: string; tracks: number; year: number | null; duration: number; firstId: number }

export function listAlbums(d: DatabaseSync, pid = 1, cat?: number): Album[] {
  return all(d, `SELECT coalesce(album, 'Unknown album') AS album, coalesce(artist, 'Unknown artist') AS artist, count(*) AS tracks,
      max(year) AS year, coalesce(sum(duration), 0) AS duration, min(id) AS firstId
    FROM media m WHERE m.missing = 0${vis(d, pid)}${inCategory("m.path", cat)} AND m.kind = 'audio' GROUP BY 1, 2 ORDER BY 2, 1`)
    .map((a) => ({ ...a, key: `${a.artist}${a.album}` }) as unknown as Album);
}

export function albumTracks(d: DatabaseSync, key: string, pid = 1): Item[] {
  const [artist, album] = key.split("\u0001");
  return all(d, `SELECT ${ITEM_SQL} ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND m.kind = 'audio' AND coalesce(m.artist, 'Unknown artist') = ? AND coalesce(m.album, 'Unknown album') = ?
    ORDER BY m.track, m.title, m.id`, artist ?? "", album ?? "").map(itemOf);
}

/** Items for a list of ids, in the given order (missing/hidden ids dropped). */
export function itemsByIds(d: DatabaseSync, ids: number[], pid = 1): Item[] {
  if (!ids.length) return [];
  const rows = all(d, `SELECT ${ITEM_SQL} ${from(pid)} WHERE m.missing = 0${vis(d, pid)} AND m.id IN (${ids.map(() => "?").join(",")})`, ...ids);
  const byId = new Map(rows.map((r) => [r.id as number, itemOf(r)]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** Path available to the profile, including titles in home-video or music-video libraries. */
export function visibleMediaPath(d: DatabaseSync, id: number, pid: number) {
  return (d.prepare("SELECT m.path FROM media m WHERE m.id = ? AND m.missing = 0" + visibleSql(restrictionsOf(d, pid)))
    .get(id) as { path: string } | undefined)?.path;
}

/** Row needed to plan playback of one file. */
export function playbackRow(d: DatabaseSync, id: number, pid = 1) {
  return d.prepare(`SELECT id, path, kind, language, duration, width, height, vcodec, acodec, container, streams, probed, gain FROM media m WHERE m.id = ? AND m.missing = 0${vis(d, pid)}`).get(id) as
    { gain: number | null; id: number; path: string; kind: string; language: string | null; duration: number | null; width: number | null; height: number | null; vcodec: string | null; acodec: string | null; container: string | null; streams: string | null; probed: number } | undefined;
}

/** Library titles whose cast or crew list a person (matched by name; kids restrictions apply): movies, plus one entry per show. */
export function personTitles(d: DatabaseSync, name: string, pid = 1): { movies: Item[]; shows: { key: string; title: string; poster: string | null }[] } {
  const like = "%\"name\":" + JSON.stringify(name).replace(/[\\%_]/g, "\\$&") + "%";
  const rows = d.prepare(`SELECT m.id, m.title, m.poster, m.show_key, m.season FROM media m WHERE m.kind = 'video' AND m.missing = 0${vis(d, pid)} AND m.meta LIKE ? ESCAPE '\\' ORDER BY m.show_key, m.season, m.episode`).all(like) as
    { id: number; title: string; poster: string | null; show_key: string; season: number | null }[];
  const shows = new Map<string, { key: string; title: string; poster: string | null }>();
  for (const r of rows) if (r.season != null && !shows.has(r.show_key)) shows.set(r.show_key, { key: r.show_key, title: r.title, poster: r.poster });
  return { movies: itemsByIds(d, rows.filter((r) => r.season == null).map((r) => r.id), pid), shows: [...shows.values()] };
}
