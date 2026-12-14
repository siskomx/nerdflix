import { applyEdits } from "./edits.js";
import { demuxer } from "./logic/demuxer.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { chaptersToMarkers } from "./logic/markers.js";
import { parseLoudnorm } from "./logic/loudness.js";
import { parseProbe, type ProbeInfo } from "./logic/probe.js";
import { mp4Truncated } from "./logic/truncated.js";
import { parseDetails, pickBest, type TmdbDetails, type TmdbResult } from "./logic/tmdb.js";

const run = promisify(execFile);

/** Store probe results; for music also artist/album/track/title tags. Chapter titles become skip markers. */
export function applyProbe(d: DatabaseSync, id: number, kind: string, info: ProbeInfo): void {
  d.prepare(
    `UPDATE media SET probed = 1, duration = ?, width = ?, height = ?, vcodec = ?, acodec = ?, container = ?, streams = ? WHERE id = ?`,
  ).run(info.duration ?? null, info.width ?? null, info.height ?? null, info.vcodec ?? null, info.acodec ?? null, info.container ?? null, JSON.stringify({ audio: info.audio, subs: info.subs, hdr: info.hdr }), id);
  if (kind === "audio") {
    d.prepare(`UPDATE media SET artist = ?, album = ?, track = ?, year = COALESCE(year, ?), title = COALESCE(?, title) WHERE id = ?`)
      .run(info.tags.artist ?? null, info.tags.album ?? null, info.tags.track ?? null, info.tags.year ?? null, info.tags.title ?? null, id);
    applyEdits(d);
    if (info.tags.gain !== undefined) d.prepare("UPDATE media SET gain = ?, gain_src = 'tag' WHERE id = ?").run(info.tags.gain, id);
  }
  const ins = d.prepare("INSERT OR IGNORE INTO markers (media_id, kind, start, end) VALUES (?, ?, ?, ?)");
  for (const m of chaptersToMarkers(info.chapters)) ins.run(id, m.kind, m.start, m.end);
}

/** Flags an MP4/MOV that ends before its last box does (interrupted copy/upload): it plays a few seconds, then the TV errors out. */
function markPartial(d: DatabaseSync, id: number, path: string): void {
  let cut = false;
  try { cut = /\.(mp4|m4v|mov|m4a)$/i.test(path) && mp4Truncated(path); } catch { /* unreadable: ffprobe's verdict stands */ }
  d.prepare("UPDATE media SET partial = ? WHERE id = ?").run(cut ? 1 : 0, id);
}

/** ffprobe every unprobed file. Returns files processed. Stops quietly when ffprobe is not installed. */
export async function probeFiles(d: DatabaseSync, limit = 500): Promise<number> {
  const rows = d.prepare("SELECT id, path, kind FROM media WHERE probed = 0 AND missing = 0 LIMIT ?").all(limit) as { id: number; path: string; kind: string }[];
  for (const r of d.prepare("SELECT id, path FROM media WHERE partial = -1 AND probed = 1 AND missing = 0 LIMIT ?").all(limit) as { id: number; path: string }[]) markPartial(d, r.id, r.path); // files probed before this check existed
  let n = 0;
  for (const r of rows) {
    try {
      const { stdout } = await run("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", ...demuxer(r.path), r.path], { timeout: 30_000, maxBuffer: 16 << 20 });
      applyProbe(d, r.id, r.kind, parseProbe(stdout));
      markPartial(d, r.id, r.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return n; // no ffprobe installed: leave unprobed, try again later
      d.prepare("UPDATE media SET probed = 1 WHERE id = ?").run(r.id); // unreadable file: do not retry forever
    }
    n++;
  }
  return n;
}

/**
 * Measure loudness (ffmpeg loudnorm, full decode) for music that has no ReplayGain tag. Slow, so callers pass a small limit.
 * A file that cannot be measured is marked so it is not retried every time.
 */
export async function measureLoudness(d: DatabaseSync, limit = 20): Promise<number> {
  const rows = d.prepare("SELECT id, path FROM media WHERE kind = 'audio' AND missing = 0 AND gain IS NULL AND gain_src IS NULL LIMIT ?").all(limit) as { id: number; path: string }[];
  let n = 0;
  for (const r of rows) {
    try {
      const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", r.path, "-vn", "-af", "loudnorm=print_format=json", "-f", "null", "-"], { timeout: 300_000, maxBuffer: 4 << 20 });
      const g = parseLoudnorm(stderr);
      d.prepare("UPDATE media SET gain = ?, gain_src = ? WHERE id = ?").run(g ?? null, g === undefined ? "none" : "measured", r.id);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return n; // no ffmpeg
      d.prepare("UPDATE media SET gain_src = 'none' WHERE id = ?").run(r.id);
    }
    n++;
  }
  return n;
}

export interface TmdbFetcher {
  search(tv: boolean, title: string, year: number | null): Promise<TmdbResult[]>;
  details(tv: boolean, id: number): Promise<TmdbDetails>;
  /** Short biography of a person (by TMDB id, else the best name match). */
  person?(name: string, id?: number): Promise<{ bio: string; born?: string; place?: string } | undefined>;
}

export function tmdbFetcher(apiKey: string): TmdbFetcher {
  const get = async <T>(path: string, params: Record<string, string>): Promise<T> => {
    const u = new URL(`https://api.themoviedb.org/3/${path}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const headers: Record<string, string> = {};
    // v4 read-access tokens are long JWTs (Bearer); v3 keys are 32 hex chars (query param).
    if (apiKey.length > 40) headers.authorization = `Bearer ${apiKey}`;
    else u.searchParams.set("api_key", apiKey);
    const res = await fetch(u, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`TMDB ${res.status}`);
    return (await res.json()) as T;
  };
  return {
    async search(tv, title, year) {
      const p: Record<string, string> = { query: title };
      if (year) p[tv ? "first_air_date_year" : "year"] = String(year);
      return (await get<{ results: TmdbResult[] }>(`search/${tv ? "tv" : "movie"}`, p)).results ?? [];
    },
    async person(name, id) {
      let pid = id;
      if (!pid) pid = (await get<{ results: { id: number }[] }>("search/person", { query: name })).results?.[0]?.id;
      if (!pid) return undefined;
      const p = await get<{ biography?: string; birthday?: string; place_of_birth?: string }>(`person/${pid}`, {});
      return { bio: p.biography ?? "", born: p.birthday ?? undefined, place: p.place_of_birth ?? undefined };
    },
    details: (tv, id) => get<TmdbDetails>(`${tv ? "tv" : "movie"}/${id}`, { append_to_response: tv ? "credits,content_ratings" : "credits,release_dates" }),
  };
}

/** Fill TMDB fields for video rows. tmdb_id 0 = searched, no confident match. One lookup per show. */
export const matchKey = (tv: boolean, showKey: string, year: number | null) => `${tv ? "tv" : "movie"}|${showKey}|${year ?? ""}`;

const FILL = `UPDATE media AS m SET tmdb_id = ?, poster = COALESCE(edits.poster, ?), backdrop = ?,
  overview = COALESCE(edits.overview, ?), tagline = ?, rating = ?, votes = ?, language = ?,
  certification = ?, collection = ?, genres = ?, meta = ?, year = COALESCE(edits.year, m.year, ?),
  title = COALESCE(edits.title, CASE WHEN m.kind = 'video' AND m.season IS NULL AND m.lib_type IS NULL
    THEN NULLIF(?, '') END, m.title), show_key = COALESCE(edits.show_key, m.show_key)
  FROM (SELECT item, title, year, poster, overview, show_key FROM (SELECT ? AS item)
    LEFT JOIN media_edits ON media_id = item) AS edits WHERE m.id = edits.item`;

/** Write TMDB details into media rows. */
function fill(d: DatabaseSync, ids: number[], tmdbId: number, det: TmdbDetails, fallbackPoster?: string | null) {
  const m = parseDetails(det);
  const year = Number((det.release_date ?? det.first_air_date ?? "").slice(0, 4)) || null;
  const upd = d.prepare(FILL);
  for (const id of ids) upd.run(tmdbId, m.poster ?? fallbackPoster ?? null, m.backdrop ?? null, m.overview ?? null, m.tagline ?? null, m.rating ?? null, m.votes ?? null,
    m.language ?? null, m.certification ?? null, m.collection ?? null, JSON.stringify(m.genres), JSON.stringify(m), year, m.title ?? null, id);
  applyEdits(d);
}

/**
 * Manually match a media row (and everything in its movie/show group) to a TMDB id, and remember it so later scans keep it.
 * `tmdbId` null clears the override and resets the group so the next refresh matches it automatically again.
 */
export async function matchManually(d: DatabaseSync, f: TmdbFetcher, id: number, tmdbId: number | null): Promise<number | undefined> {
  const r = d.prepare("SELECT season, show_key, year FROM media WHERE id = ?").get(id) as { season: number | null; show_key: string; year: number | null } | undefined;
  if (!r) return undefined;
  const tv = r.season != null, k = matchKey(tv, r.show_key, r.year);
  const group = (d.prepare("SELECT id FROM media WHERE kind = 'video' AND show_key = ? AND (season IS NOT NULL) = ? AND year IS ?").all(r.show_key, tv ? 1 : 0, r.year) as { id: number }[]).map((x) => x.id);
  if (tmdbId == null) {
    d.prepare("DELETE FROM match_overrides WHERE k = ?").run(k);
    d.prepare(`UPDATE media SET tmdb_id = NULL WHERE id IN (${group.map(() => "?").join(",")})`).run(...group);
    return group.length;
  }
  const det = await f.details(tv, tmdbId);
  d.prepare("INSERT INTO match_overrides (k, tmdb_id) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET tmdb_id = excluded.tmdb_id").run(k, tmdbId);
  fill(d, group, tmdbId, det);
  return group.length;
}

export async function refreshMetadata(d: DatabaseSync, f: TmdbFetcher, limit = 100): Promise<{ matched: number; unmatched: number }> {
  // Movies matched before titles were stored: fetch the TMDB title once and keep it in meta.
  const old = d.prepare("SELECT DISTINCT tmdb_id t FROM media WHERE kind = 'video' AND season IS NULL AND lib_type IS NULL AND tmdb_id > 0 AND meta IS NOT NULL AND json_extract(meta, '$.title') IS NULL LIMIT 30").all() as { t: number }[];
  for (const { t } of old) {
    try { const det = await f.details(false, t); d.prepare("UPDATE media SET meta = json_set(meta, '$.title', ?) WHERE tmdb_id = ? AND season IS NULL AND lib_type IS NULL").run(det.title ?? "", t); } catch { /* retried on the next refresh */ }
  }
  const rows = d.prepare("SELECT id, title, year, season, show_key FROM media WHERE kind = 'video' AND missing = 0 AND tmdb_id IS NULL AND lib_type IS NULL LIMIT ?").all(limit) as
    { id: number; title: string; year: number | null; season: number | null; show_key: string }[];
  const upd = d.prepare(FILL);
  const none = d.prepare("UPDATE media SET tmdb_id = 0 WHERE id = ?");
  const cache = new Map<string, { hit: TmdbResult; meta: ReturnType<typeof parseDetails> } | undefined>();
  const override = d.prepare("SELECT tmdb_id FROM match_overrides WHERE k = ?");
  let matched = 0, unmatched = 0;
  for (const r of rows) {
    const tv = r.season != null;
    const k = `${tv}|${r.show_key}|${r.year ?? ""}`;
    if (!cache.has(k)) {
      const ov = (override.get(matchKey(tv, r.show_key, r.year)) as { tmdb_id: number } | undefined)?.tmdb_id;
      if (ov) { const det = await f.details(tv, ov); cache.set(k, { hit: { id: ov, release_date: det.release_date, first_air_date: det.first_air_date, poster_path: det.poster_path, overview: det.overview }, meta: parseDetails(det) }); }
      else {
        const hit = pickBest(await f.search(tv, r.title, r.year), r.title, r.year ?? undefined);
        cache.set(k, hit && { hit, meta: parseDetails(await f.details(tv, hit.id)) });
      }
    }
    const c = cache.get(k);
    if (!c) { none.run(r.id); unmatched++; continue; }
    const m = c.meta;
    const year = Number((c.hit.release_date ?? c.hit.first_air_date ?? "").slice(0, 4)) || null;
    upd.run(c.hit.id, m.poster ?? c.hit.poster_path ?? null, m.backdrop ?? null, m.overview ?? c.hit.overview ?? null, m.tagline ?? null,
      m.rating ?? null, m.votes ?? null, m.language ?? null, m.certification ?? null, m.collection ?? null,
      JSON.stringify(m.genres), JSON.stringify(m), year, m.title ?? null, r.id);
    matched++;
  }
  applyEdits(d);
  return { matched, unmatched };
}

/** Probe a single file now (used when playing something the scan-time probe has not reached yet). */
export async function probeOne(d: DatabaseSync, id: number): Promise<boolean> {
  const r = d.prepare("SELECT id, path, kind FROM media WHERE id = ?").get(id) as { id: number; path: string; kind: string } | undefined;
  if (!r) return false;
  try {
    const { stdout } = await run("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", ...demuxer(r.path), r.path], { timeout: 30_000, maxBuffer: 16 << 20 });
    applyProbe(d, r.id, r.kind, parseProbe(stdout));
    markPartial(d, r.id, r.path);
    return true;
  } catch {
    return false;
  }
}
