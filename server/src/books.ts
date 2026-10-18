import { DatabaseSync } from "node:sqlite";
import { readdirSync, statSync } from "node:fs";
import { basename, extname, join, sep } from "node:path";
import { hiddenFrom, inCategory } from "./libraries.js";
import { epubInfo, openZip } from "./logic/epub.js";

export const BOOK_FORMATS = new Set([".epub", ".pdf"]);

export function initBooks(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS books (
      id INTEGER PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      author TEXT,
      format TEXT NOT NULL CHECK (format IN ('epub','pdf')),
      cover TEXT,
      size INTEGER NOT NULL,
      added_at INTEGER NOT NULL,
      missing INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS book_progress (
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      loc TEXT NOT NULL,
      pct REAL NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY (profile_id, book_id)
    );`);
}

/** Adds .epub and .pdf files under root. A file whose metadata cannot be read keeps its file name as title. */
export function scanBooks(root: string, d: DatabaseSync, now = Date.now()): number {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && BOOK_FORMATS.has(extname(e.name).toLowerCase()));
  const up = d.prepare(`INSERT INTO books (path, title, author, format, cover, size, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET title=excluded.title, author=excluded.author, cover=excluded.cover, size=excluded.size, missing=0`);
  d.exec("BEGIN");
  try {
    const pre = root.endsWith(sep) ? root : root + sep;
    d.prepare("UPDATE books SET missing = 1 WHERE substr(path, 1, ?) = ?").run(pre.length, pre);
    for (const e of files) {
      const path = join(e.parentPath, e.name), ext = extname(e.name).toLowerCase(), format = ext.slice(1);
      let title = basename(e.name, extname(e.name)), author: string | null = null, cover: string | null = null;
      if (format === "epub") {
        try { const z = openZip(path); try { const i = epubInfo(z); title = i.title; author = i.author; cover = i.cover; } finally { z.close(); } } catch { /* unreadable: keep the file name */ }
      }
      up.run(path, title, author, format, cover, statSync(path).size, now);
    }
    d.exec("COMMIT");
  } catch (e) { d.exec("ROLLBACK"); throw e; }
  return files.length;
}

export interface BookRow { id: number; path: string; title: string; author: string | null; format: "epub" | "pdf"; cover: string | null; pct: number | null; loc: string | null }

const SELECT = "SELECT b.id, b.path, b.title, b.author, b.format, b.cover, p.pct, p.loc FROM books b LEFT JOIN book_progress p ON p.book_id = b.id AND p.profile_id = ? WHERE b.missing = 0";

export const listBooks = (d: DatabaseSync, profile: number, cat?: number) => d.prepare(`${SELECT}${inCategory("b.path", cat)}${hiddenFrom(d, "b.path", profile)} ORDER BY lower(b.title)`).all(profile) as unknown as BookRow[];
export const getBook = (d: DatabaseSync, profile: number, id: number) => d.prepare(`${SELECT}${hiddenFrom(d, "b.path", profile)} AND b.id = ?`).get(profile, id) as BookRow | undefined;

export function saveBookProgress(d: DatabaseSync, profile: number, id: number, loc: string, pct: number, now = Date.now()): boolean {
  if (!d.prepare("SELECT 1 FROM books WHERE id = ? AND missing = 0").get(id)) return false;
  d.prepare(`INSERT INTO book_progress (profile_id, book_id, loc, pct, updated) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(profile_id, book_id) DO UPDATE SET loc=excluded.loc, pct=excluded.pct, updated=excluded.updated`).run(profile, id, loc.slice(0, 200), Math.min(1, Math.max(0, pct)), now);
  return true;
}
