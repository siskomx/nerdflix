import { DatabaseSync } from "node:sqlite";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
import { hiddenFrom, inCategory } from "./libraries.js";
import { parseExif } from "./logic/exif.js";

export const PHOTO_FORMATS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);

export function initPhotos(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS photos (
      id INTEGER PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      album TEXT NOT NULL,
      taken INTEGER NOT NULL,
      lat REAL,
      lon REAL,
      size INTEGER NOT NULL,
      added_at INTEGER NOT NULL,
      missing INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS photos_album ON photos(album, taken);`);
}

function exifOf(path: string) {
  const fd = openSync(path, "r");
  try { const b = Buffer.alloc(131072); return parseExif(b.subarray(0, readSync(fd, b, 0, b.length, 0))); } finally { closeSync(fd); }
}

/** Adds image files under a photo library. Album = the folder the picture is in; taken = EXIF capture time, else the file's date. */
export function scanPhotos(root: string, d: DatabaseSync, now = Date.now()): number {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && PHOTO_FORMATS.has(extname(e.name).toLowerCase()) && !e.name.startsWith("."));
  const up = d.prepare(`INSERT INTO photos (path, title, album, taken, lat, lon, size, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET title=excluded.title, album=excluded.album, taken=excluded.taken, lat=excluded.lat, lon=excluded.lon, size=excluded.size, missing=0`);
  const pre = root.endsWith(sep) ? root : root + sep;
  d.exec("BEGIN");
  try {
    d.prepare("UPDATE photos SET missing = 1 WHERE substr(path, 1, ?) = ?").run(pre.length, pre);
    for (const e of files) {
      const path = join(e.parentPath, e.name), st = statSync(path), ext = extname(e.name).toLowerCase();
      let x: ReturnType<typeof exifOf> = {};
      if (ext === ".jpg" || ext === ".jpeg") try { x = exifOf(path); } catch { /* unreadable: use the file date */ }
      const rel = relative(root, e.parentPath).split(sep).join("/");
      up.run(path, basename(e.name, extname(e.name)), rel || basename(root), x.taken ?? Math.round(st.mtimeMs), x.lat ?? null, x.lon ?? null, st.size, now);
    }
    d.exec("COMMIT");
  } catch (e) { d.exec("ROLLBACK"); throw e; }
  return files.length;
}

export interface PhotoRow { id: number; title: string; album: string; taken: number; lat: number | null; lon: number | null }

export const listPhotos = (d: DatabaseSync, pid: number, album?: string, cat?: number) =>
  d.prepare(`SELECT id, title, album, taken, lat, lon FROM photos WHERE missing = 0${album ? " AND album = ?" : ""}${inCategory("path", cat)}${hiddenFrom(d, "path", pid)} ORDER BY taken, id`).all(...(album ? [album] : [])) as unknown as PhotoRow[];

export const listPhotoAlbums = (d: DatabaseSync, pid: number, cat?: number) =>
  d.prepare(`SELECT album, count(*) AS count, min(taken) AS first, max(taken) AS last, (SELECT id FROM photos p2 WHERE p2.album = p.album AND p2.missing = 0${hiddenFrom(d, "p2.path", pid)} ORDER BY taken LIMIT 1) AS cover
    FROM photos p WHERE missing = 0${inCategory("path", cat)}${hiddenFrom(d, "path", pid)} GROUP BY album ORDER BY max(taken) DESC`).all() as unknown as { album: string; count: number; first: number; last: number; cover: number }[];

export const photoPath = (d: DatabaseSync, id: number) => (d.prepare("SELECT path FROM photos WHERE id = ? AND missing = 0").get(id) as { path: string } | undefined)?.path;
