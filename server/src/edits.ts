import type { DatabaseSync } from "node:sqlite";

/** Admin edits to a media row. Kept in their own table and re-applied after scans, TMDB fills and probes, so they survive (the lock). */
export interface Edit { title?: string; year?: number; overview?: string; poster?: string; showKey?: string }

export const initEdits = (d: DatabaseSync) => d.exec(
  "CREATE TABLE IF NOT EXISTS media_edits (media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE, title TEXT, year INTEGER, overview TEXT, poster TEXT, show_key TEXT)");

/** Re-writes every edited field onto media. Cheap: the table only holds what an admin touched. */
export const applyEdits = (d: DatabaseSync) => {
  // A matched movie takes its TMDB title (a rescan resets it to the file name), then admin edits go on top.
  try { d.exec("UPDATE media SET title = json_extract(meta, '$.title') WHERE kind = 'video' AND season IS NULL AND lib_type IS NULL AND tmdb_id > 0 AND json_extract(meta, '$.title') <> '' AND title <> json_extract(meta, '$.title')"); } catch { /* no meta column yet */ }
  d.exec(
  `UPDATE media SET title = COALESCE((SELECT title FROM media_edits WHERE media_id = media.id), title),
     year = COALESCE((SELECT year FROM media_edits WHERE media_id = media.id), year),
     overview = COALESCE((SELECT overview FROM media_edits WHERE media_id = media.id), overview),
     poster = COALESCE((SELECT poster FROM media_edits WHERE media_id = media.id), poster),
     show_key = COALESCE((SELECT show_key FROM media_edits WHERE media_id = media.id), show_key)
   WHERE id IN (SELECT media_id FROM media_edits)`);
};

const POSTER = /^\/[\w.-]{1,80}\.(jpg|jpeg|png|webp)$/i; // a TMDB image path (the client builds the URL), never a free URL

/** Validates a partial edit; `null` for a field clears it (the scanned/TMDB value comes back on the next rescan or refresh). Returns an error string or the clean edit. */
export function parseEdit(b: unknown): Partial<Record<keyof Edit, string | number | null>> | string {
  if (!b || typeof b !== "object") return "expected an object";
  const o = b as Record<string, unknown>, out: Partial<Record<keyof Edit, string | number | null>> = {};
  for (const k of Object.keys(o)) if (!["title", "year", "overview", "poster", "showKey"].includes(k)) return `unknown field ${k}`;
  if ("title" in o) { if (o.title !== null && (typeof o.title !== "string" || !o.title.trim() || o.title.length > 200)) return "bad title"; out.title = o.title === null ? null : (o.title as string).trim(); }
  if ("year" in o) { if (o.year !== null && !(Number.isInteger(o.year) && (o.year as number) >= 1880 && (o.year as number) <= 2200)) return "bad year"; out.year = o.year as number | null; }
  if ("overview" in o) { if (o.overview !== null && (typeof o.overview !== "string" || o.overview.length > 5000)) return "bad overview"; out.overview = o.overview as string | null; }
  if ("poster" in o) { if (o.poster !== null && (typeof o.poster !== "string" || !POSTER.test(o.poster))) return "bad poster (expected a TMDB image path like /abc.jpg)"; out.poster = o.poster as string | null; }
  if ("showKey" in o) { if (o.showKey !== null && (typeof o.showKey !== "string" || !o.showKey || o.showKey.length > 200)) return "bad showKey"; out.showKey = o.showKey as string | null; }
  return out;
}

const COL: Record<keyof Edit, string> = { title: "title", year: "year", overview: "overview", poster: "poster", showKey: "show_key" };

export function setEdit(d: DatabaseSync, id: number, e: NonNullable<ReturnType<typeof parseEdit>> & object): boolean {
  if (!d.prepare("SELECT 1 FROM media WHERE id = ?").get(id)) return false;
  d.prepare("INSERT OR IGNORE INTO media_edits (media_id) VALUES (?)").run(id);
  for (const [k, v] of Object.entries(e) as [keyof Edit, string | number | null][]) d.prepare(`UPDATE media_edits SET ${COL[k]} = ? WHERE media_id = ?`).run(v, id);
  d.prepare("DELETE FROM media_edits WHERE media_id = ? AND title IS NULL AND year IS NULL AND overview IS NULL AND poster IS NULL AND show_key IS NULL").run(id);
  applyEdits(d);
  return true;
}

export const getEdit = (d: DatabaseSync, id: number) =>
  (d.prepare("SELECT title, year, overview, poster, show_key AS showKey FROM media_edits WHERE media_id = ?").get(id) ?? {}) as Edit;

/** Merge: `id` joins the movie/show group of `into` (same show_key and year). Split: `id` gets its own group. */
export function mergeInto(d: DatabaseSync, id: number, into: number): boolean {
  const t = d.prepare("SELECT show_key, year FROM media WHERE id = ?").get(into) as { show_key: string; year: number | null } | undefined;
  if (!t || id === into) return false;
  return setEdit(d, id, { showKey: t.show_key, ...(t.year != null ? { year: t.year } : {}) });
}
export const split = (d: DatabaseSync, id: number) => setEdit(d, id, { showKey: `split-${id}` });
