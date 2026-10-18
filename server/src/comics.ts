import { DatabaseSync } from "node:sqlite";
import { readdirSync, statSync } from "node:fs";
import { basename, extname, join, sep } from "node:path";
import { hiddenFrom, inCategory } from "./libraries.js";
import { openZip } from "./logic/epub.js";

// ponytail: .cbz only (a zip of page images). .cbr is RAR and needs an unrar tool; add when one is bundled.
export const COMIC_FORMATS = new Set([".cbz"]);
const PAGE_EXT = /\.(jpe?g|png|webp|gif)$/i;

export function initComics(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS comics (
      id INTEGER PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      pages INTEGER NOT NULL,
      size INTEGER NOT NULL,
      added_at INTEGER NOT NULL,
      missing INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS comic_progress (
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      comic_id INTEGER NOT NULL REFERENCES comics(id) ON DELETE CASCADE,
      page INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY (profile_id, comic_id)
    );`);
}

/** Page image names of a cbz in reading order (numbers compared as numbers, so 2.jpg comes before 10.jpg). */
export function comicPages(names: string[]): string[] {
  return names.filter((n) => PAGE_EXT.test(n) && !n.startsWith("__MACOSX/") && !basename(n).startsWith(".")).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

export function scanComics(root: string, d: DatabaseSync, now = Date.now()): number {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && COMIC_FORMATS.has(extname(e.name).toLowerCase()));
  const up = d.prepare(`INSERT INTO comics (path, title, pages, size, added_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET title=excluded.title, pages=excluded.pages, size=excluded.size, missing=0`);
  const pre = root.endsWith(sep) ? root : root + sep;
  d.exec("BEGIN");
  try {
    d.prepare("UPDATE comics SET missing = 1 WHERE substr(path, 1, ?) = ?").run(pre.length, pre);
    for (const e of files) {
      const path = join(e.parentPath, e.name);
      let pages = 0;
      try { const z = openZip(path); try { pages = comicPages(z.names).length; } finally { z.close(); } } catch { /* unreadable: listed with 0 pages, the reader reports it */ }
      up.run(path, basename(e.name, extname(e.name)), pages, statSync(path).size, now);
    }
    d.exec("COMMIT");
  } catch (e) { d.exec("ROLLBACK"); throw e; }
  return files.length;
}

export interface ComicRow { id: number; path: string; title: string; pages: number; page: number | null }
const SELECT = "SELECT c.id, c.path, c.title, c.pages, p.page FROM comics c LEFT JOIN comic_progress p ON p.comic_id = c.id AND p.profile_id = ? WHERE c.missing = 0";
export const listComics = (d: DatabaseSync, profile: number, cat?: number) => d.prepare(`${SELECT}${inCategory("c.path", cat)}${hiddenFrom(d, "c.path", profile)} ORDER BY lower(c.title)`).all(profile) as unknown as ComicRow[];
export const getComic = (d: DatabaseSync, profile: number, id: number) => d.prepare(`${SELECT}${hiddenFrom(d, "c.path", profile)} AND c.id = ?`).get(profile, id) as ComicRow | undefined;

export function saveComicProgress(d: DatabaseSync, profile: number, id: number, page: number, now = Date.now()): boolean {
  const c = d.prepare("SELECT pages FROM comics WHERE id = ? AND missing = 0").get(id) as { pages: number } | undefined;
  if (!c) return false;
  d.prepare(`INSERT INTO comic_progress (profile_id, comic_id, page, updated) VALUES (?, ?, ?, ?)
    ON CONFLICT(profile_id, comic_id) DO UPDATE SET page=excluded.page, updated=excluded.updated`).run(profile, id, Math.min(Math.max(0, Math.trunc(page)), Math.max(0, c.pages - 1)), now);
  return true;
}
