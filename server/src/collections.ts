import type { DatabaseSync } from "node:sqlite";
import { itemsByIds } from "./media.js";

/** Collections: named, hand-picked groups of titles shared by every profile (edited by the admin only). Each profile only sees items it may watch. */
export function initCollections(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS collections (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS collection_items (
      collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      pos INTEGER NOT NULL, PRIMARY KEY (collection_id, media_id)
    );`);
}

const ids = (d: DatabaseSync, id: number) => (d.prepare("SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY pos").all(id) as { media_id: number }[]).map((r) => r.media_id);

/** Non-empty collections for this profile with their first `limit` visible items (Home rows). */
export function listCollections(d: DatabaseSync, profile: number, limit = 20) {
  const rows = d.prepare("SELECT id, name FROM collections ORDER BY name COLLATE NOCASE").all() as { id: number; name: string }[];
  return rows.map((c) => {
    const items = itemsByIds(d, ids(d, c.id), profile);
    return { ...c, count: items.length, items: items.slice(0, limit) };
  }).filter((c) => c.count > 0);
}

export function getCollection(d: DatabaseSync, profile: number, id: number) {
  const c = d.prepare("SELECT id, name FROM collections WHERE id = ?").get(id) as { id: number; name: string } | undefined;
  return c && { ...c, items: itemsByIds(d, ids(d, id), profile) };
}

export function createCollection(d: DatabaseSync, name: unknown, now: number): number | string {
  const n = typeof name === "string" ? name.trim().slice(0, 80) : "";
  if (!n) return "name required";
  if (d.prepare("SELECT 1 FROM collections WHERE name = ?").get(n)) return "a collection with that name exists";
  return Number(d.prepare("INSERT INTO collections (name, created_at) VALUES (?, ?)").run(n, now).lastInsertRowid);
}

export function renameCollection(d: DatabaseSync, id: number, name: unknown): boolean | string {
  const n = typeof name === "string" ? name.trim().slice(0, 80) : "";
  if (!n) return "name required";
  if (d.prepare("SELECT 1 FROM collections WHERE name = ? AND id <> ?").get(n, id)) return "a collection with that name exists";
  return d.prepare("UPDATE collections SET name = ? WHERE id = ?").run(n, id).changes > 0;
}

export const deleteCollection = (d: DatabaseSync, id: number) => d.prepare("DELETE FROM collections WHERE id = ?").run(id).changes > 0;

export function addToCollection(d: DatabaseSync, id: number, mediaIds: number[]): number | undefined {
  if (!d.prepare("SELECT 1 FROM collections WHERE id = ?").get(id)) return undefined;
  let pos = (d.prepare("SELECT COALESCE(MAX(pos), -1) AS m FROM collection_items WHERE collection_id = ?").get(id) as { m: number }).m;
  const ins = d.prepare("INSERT OR IGNORE INTO collection_items (collection_id, media_id, pos) SELECT ?, id, ? FROM media WHERE id = ?");
  let n = 0;
  for (const m of mediaIds) if (Number.isInteger(m) && ins.run(id, pos + 1, m).changes) { pos++; n++; }
  return n;
}

export const removeFromCollection = (d: DatabaseSync, id: number, mediaId: number) =>
  d.prepare("DELETE FROM collection_items WHERE collection_id = ? AND media_id = ?").run(id, mediaId).changes > 0;
