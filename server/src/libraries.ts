import { DatabaseSync } from "node:sqlite";
import { promises as fsp, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { scan } from "./library.js";
import { scanBooks } from "./books.js";
import { scanPhotos } from "./photos.js";
import { scanComics } from "./comics.js";
import { scanGames } from "./games.js";

// Types added later (homevideos) are already allowed by the table; they join this list when their scanner exists.
export type CategoryType = "video" | "audio" | "books" | "photos" | "comics" | "musicvideos" | "homevideos" | "games";
export const CATEGORY_TYPES: CategoryType[] = ["video", "audio", "books", "photos", "comics", "musicvideos", "homevideos", "games"];
const ALL_TYPES = "'video','audio','books','photos','comics','musicvideos','homevideos','games'";
export interface Category { id: number; name: string; type: CategoryType }
export interface Library { id: number; name: string; path: string; categoryId: number | null; ownerProfile: number | null }

const BASIC: [string, CategoryType][] = [["Movies", "video"], ["TV Shows", "video"], ["Anime", "video"], ["Documentaries", "video"], ["Music", "audio"], ["Books", "books"]];

/** Categories are user-made; the basic ones are seeded once (deleting one keeps it deleted). */
export function initLibraries(d: DatabaseSync): void {
  const old = d.prepare("SELECT sql FROM sqlite_master WHERE name = 'categories'").get() as { sql: string } | undefined;
  if (old && !old.sql.includes("'photos'")) { // older databases only allow video/audio/books: rebuild the table (foreign keys off so libraries keep their category)
    d.exec(`PRAGMA foreign_keys = OFF; BEGIN;
      CREATE TABLE categories_new (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, type TEXT NOT NULL CHECK (type IN (${ALL_TYPES})));
      INSERT INTO categories_new SELECT id, name, type FROM categories; DROP TABLE categories; ALTER TABLE categories_new RENAME TO categories;
      COMMIT; PRAGMA foreign_keys = ON;`);
  }
  d.exec(`
    CREATE TABLE IF NOT EXISTS categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, type TEXT NOT NULL CHECK (type IN (${ALL_TYPES})));
    CREATE TABLE IF NOT EXISTS libraries (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
      category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL
    );`);
  if (!(d.prepare("PRAGMA table_info(libraries)").all() as { name: string }[]).some((c) => c.name === "owner_profile")) d.exec("ALTER TABLE libraries ADD COLUMN owner_profile INTEGER"); // NULL = shared with everyone
  if (!d.prepare("SELECT 1 FROM settings WHERE k = 'categories_seeded'").get()) {
    const ins = d.prepare("INSERT OR IGNORE INTO categories (name, type) VALUES (?, ?)");
    for (const [n, t] of BASIC) ins.run(n, t);
    d.prepare("INSERT INTO settings (k, v) VALUES ('categories_seeded', '1')").run();
  }
}

/** `used` = how many libraries are filed under it, so clients only offer filters that would show something. */
export const listCategories = (d: DatabaseSync) =>
  d.prepare("SELECT c.id, c.name, c.type, (SELECT count(*) FROM libraries l WHERE l.category_id = c.id) AS used FROM categories c ORDER BY c.id").all() as unknown as (Category & { used: number })[];
export const listLibraries = (d: DatabaseSync) =>
  d.prepare("SELECT id, name, path, category_id AS categoryId, owner_profile AS ownerProfile FROM libraries ORDER BY id").all() as unknown as Library[];

export function addCategory(d: DatabaseSync, name: unknown, type: unknown): Category | string {
  const n = typeof name === "string" ? name.trim().slice(0, 40) : "";
  if (!n) return "name required";
  if (!CATEGORY_TYPES.includes(type as CategoryType)) return `type must be one of: ${CATEGORY_TYPES.join(", ")}`;
  if (d.prepare("SELECT 1 FROM categories WHERE name = ?").get(n)) return "a category with that name exists";
  const id = Number(d.prepare("INSERT INTO categories (name, type) VALUES (?, ?)").run(n, type as string).lastInsertRowid);
  return { id, name: n, type: type as CategoryType };
}

export const deleteCategory = (d: DatabaseSync, id: number) => d.prepare("DELETE FROM categories WHERE id = ?").run(id).changes > 0;

/** The path must be an existing folder inside `mediaRoot` (symlinks resolved), so the API cannot be used to read elsewhere on the host. */
export function insideRoot(roots: string | string[], p: unknown): string | undefined {
  if (typeof p !== "string" || !p) return undefined;
  const list = ([] as string[]).concat(roots);
  for (const r of list) {
    try {
      const root = realpathSync(r), full = realpathSync(isAbsolute(p) ? p : resolve(root, p));
      const rel = relative(root, full);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return full;
    } catch { /* try the next root */ }
  }
  return undefined;
}

export function addLibrary(d: DatabaseSync, mediaRoot: string | string[], b: { name?: unknown; path?: unknown; categoryId?: unknown }): Library | string {
  const full = insideRoot(mediaRoot, b.path);
  if (!full) return "path must be an existing folder inside the media root";
  const cat = b.categoryId == null ? null : Number(b.categoryId);
  if (cat !== null && !d.prepare("SELECT 1 FROM categories WHERE id = ?").get(cat)) return "unknown category";
  if (d.prepare("SELECT 1 FROM libraries WHERE path = ?").get(full)) return "that folder is already a library";
  const name = (typeof b.name === "string" && b.name.trim()) || full.split(sep).filter(Boolean).pop() || "Library";
  const id = Number(d.prepare("INSERT INTO libraries (name, path, category_id) VALUES (?, ?, ?)").run(name.slice(0, 60), full, cat).lastInsertRowid);
  return { id, name: name.slice(0, 60), path: full, categoryId: cat, ownerProfile: null };
}

export function setLibraryCategory(d: DatabaseSync, id: number, categoryId: unknown): boolean {
  const cat = categoryId == null ? null : Number(categoryId);
  if (cat !== null && !d.prepare("SELECT 1 FROM categories WHERE id = ?").get(cat)) return false;
  return d.prepare("UPDATE libraries SET category_id = ? WHERE id = ?").run(cat, id).changes > 0;
}

/** Who a library belongs to: a profile id (only that profile sees it) or null (shared with everyone). */
export function setLibraryOwner(d: DatabaseSync, id: number, owner: unknown): boolean {
  const o = owner == null ? null : Number(owner);
  if (o !== null && !d.prepare("SELECT 1 FROM profiles WHERE id = ?").get(o)) return false;
  return d.prepare("UPDATE libraries SET owner_profile = ? WHERE id = ?").run(o, id).changes > 0;
}

/** SQL fragment hiding files (path column `col`) that sit in a library owned by another profile. */
export const hiddenFrom = (d: DatabaseSync, col: string, pid: number) => {
  try { if (!d.prepare("SELECT 1 FROM libraries WHERE owner_profile IS NOT NULL").get()) return ""; } catch { return ""; } // no table/column yet: nothing is private
  return ` AND NOT EXISTS (SELECT 1 FROM libraries l WHERE l.owner_profile IS NOT NULL AND l.owner_profile <> ${pid | 0} AND substr(${col}, 1, length(l.path) + 1) IN (l.path || '/', l.path || '\\'))`;
};

export function renameLibrary(d: DatabaseSync, id: number, name: unknown): boolean {
  const n = typeof name === "string" ? name.trim().slice(0, 60) : "";
  return !!n && d.prepare("UPDATE libraries SET name = ? WHERE id = ?").run(n, id).changes > 0;
}

/** Removing a library hides its files (missing=1) but keeps rows, so watch history returns if the folder is added again. */
export function deleteLibrary(d: DatabaseSync, id: number): boolean {
  const l = d.prepare("SELECT path FROM libraries WHERE id = ?").get(id) as { path: string } | undefined;
  if (!l) return false;
  d.prepare("DELETE FROM libraries WHERE id = ?").run(id);
  const pre = l.path + sep;
  for (const t of ["media", "books", "photos", "comics", "games"]) d.prepare(`UPDATE ${t} SET missing = 1 WHERE substr(path, 1, ?) = ?`).run(pre.length, pre);
  return true;
}

// Mounts can stall; these run on the thread pool and give up after 5 s so a dead share cannot freeze the server.
const within = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error("storage timed out")), 5000).unref())]);

/** Async insideRoot for request handlers. */
export async function insideRootAsync(roots: string | string[], p: unknown): Promise<string | undefined> {
  if (typeof p !== "string" || !p) return undefined;
  for (const r of ([] as string[]).concat(roots)) {
    try {
      const root = await within(fsp.realpath(r)), full = await within(fsp.realpath(isAbsolute(p) ? p : resolve(root, p)));
      const rel = relative(root, full);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return full;
    } catch { /* try the next root */ }
  }
  return undefined;
}

/** Sub-folders of a folder inside the media root, for the folder picker. */
export async function browse(roots: string[], p: unknown): Promise<{ path: string; parent: string | null; dirs: string[] } | undefined> {
  const full = await insideRootAsync(roots, p ?? roots[0]);
  if (!full) return undefined;
  let root = "";
  for (const r of roots) { try { const x = await within(fsp.realpath(r)); if (full === x || full.startsWith(x + sep)) { root = x; break; } } catch { /* offline root */ } }
  const dirs = (await within(fsp.readdir(full, { withFileTypes: true }))).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  return { path: full, parent: full === root || !root ? null : resolve(full, ".."), dirs };
}

/** "Artist - Title" file names; anything else keeps the whole name as the title. */
export function parseMusicVideo(file: string): { artist: string | null; title: string } {
  const base = file.replace(/\.[^.]+$/, ""), i = base.indexOf(" - ");
  return i > 0 && i < base.length - 3 ? { artist: base.slice(0, i).trim(), title: base.slice(i + 3).trim() } : { artist: null, title: base.trim() };
}

/** Files of a music-video / home-video library are kept out of movie and show lists (lib_type), and need no metadata lookups. A library moved to another category releases its files. */
export function tagVideos(d: DatabaseSync, root: string, type: CategoryType | undefined): void {
  const pre = root.endsWith(sep) ? root : root + sep;
  if (type !== "musicvideos" && type !== "homevideos") { d.prepare("UPDATE media SET lib_type = NULL WHERE lib_type IS NOT NULL AND substr(path, 1, ?) = ?").run(pre.length, pre); return; }
  d.prepare("UPDATE media SET lib_type = ? WHERE kind = 'video' AND substr(path, 1, ?) = ?").run(type, pre.length, pre);
  if (type === "homevideos") { // date = when the file was last written (usually when it was filmed or copied off the camera)
    const set = d.prepare("UPDATE media SET taken = ? WHERE id = ?");
    for (const r of d.prepare("SELECT id, path FROM media WHERE lib_type = 'homevideos' AND substr(path, 1, ?) = ?").all(pre.length, pre) as { id: number; path: string }[])
      try { set.run(Math.round(statSync(r.path).mtimeMs), r.id); } catch { /* vanished mid-scan */ }
    return;
  }
  if (type !== "musicvideos") return;
  const upd = d.prepare("UPDATE media SET artist = ?, title = ? WHERE id = ?");
  for (const r of d.prepare("SELECT id, path FROM media WHERE lib_type = 'musicvideos' AND substr(path, 1, ?) = ?").all(pre.length, pre) as { id: number; path: string }[]) {
    const p = parseMusicVideo(r.path.split(/[\\/]/).pop()!);
    upd.run(p.artist, p.title, r.id);
  }
}

/** SQL fragment limiting `col` (a path column) to files in libraries of category `cat`. Nested libraries both match; that is intended. */
export const inCategory = (col: string, cat: number | undefined) =>
  cat ? ` AND EXISTS (SELECT 1 FROM libraries l WHERE l.category_id = ${cat | 0} AND substr(${col}, 1, length(l.path) + 1) IN (l.path || '/', l.path || '\\'))` : "";

/**
 * Scans every library (video/audio for video, audio or uncategorised ones; books for books or uncategorised ones).
 * With no libraries yet, the media root becomes the first one so a fresh install still works.
 * An offline library throws only if it is the sole one; otherwise it is skipped and reported.
 */
export function scanAll(d: DatabaseSync, mediaRoot: string, now = Date.now()): { scanned: number; books: number; photos: number; comics: number; games: number; offline: string[] } {
  if (!listLibraries(d).length) {
    const root = insideRoot(mediaRoot, mediaRoot);
    if (root) d.prepare("INSERT OR IGNORE INTO libraries (name, path, category_id) VALUES ('Library', ?, NULL)").run(root);
  }
  const libs = listLibraries(d);
  const types = new Map(listCategories(d).map((c) => [c.id, c.type]));
  let scanned = 0, books = 0, photos = 0, comics = 0, games = 0;
  const offline: string[] = [];
  let firstError: Error | undefined;
  for (const l of libs) {
    const t = l.categoryId == null ? undefined : types.get(l.categoryId);
    try {
      if (t === "photos") photos += scanPhotos(l.path, d, now);
      else if (t === "comics") comics += scanComics(l.path, d, now);
      else if (t === "games") games += scanGames(l.path, d, now);
      else if (t !== "books") scanned += scan(l.path, d, now, t === "audio" ? "audio" : t === undefined ? undefined : "video");
      if (t === undefined || t === "books") books += scanBooks(l.path, d, now);
      if (t !== "photos" && t !== "comics" && t !== "books" && t !== "games") tagVideos(d, l.path, t);
    } catch (e) { offline.push(l.name); firstError ??= e as Error; }
  }
  if (offline.length === libs.length && firstError) throw firstError;
  return { scanned, books, photos, comics, games, offline };
}
