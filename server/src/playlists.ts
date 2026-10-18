import type { DatabaseSync } from "node:sqlite";
import { itemsByIds } from "./media.js";

/** Per-profile playlists of media items (tracks and videos), kept in a user-chosen order. */
export function initPlaylists(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS playlists (
      id INTEGER PRIMARY KEY, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      name TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS playlist_items (
      playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      pos INTEGER NOT NULL, PRIMARY KEY (playlist_id, media_id)
    );`);
}

const owns = (d: DatabaseSync, id: number, profile: number) => !!d.prepare("SELECT 1 FROM playlists WHERE id = ? AND profile_id = ?").get(id, profile);
const cleanName = (n: unknown) => (typeof n === "string" ? n.trim().slice(0, 80) : "");

export const listPlaylists = (d: DatabaseSync, profile: number) =>
  d.prepare(`SELECT p.id, p.name, (SELECT COUNT(*) FROM playlist_items i WHERE i.playlist_id = p.id) AS count
    FROM playlists p WHERE p.profile_id = ? ORDER BY p.name COLLATE NOCASE`).all(profile);

export function createPlaylist(d: DatabaseSync, profile: number, name: unknown, now: number): number | string {
  const n = cleanName(name);
  if (!n) return "name required";
  return Number(d.prepare("INSERT INTO playlists (profile_id, name, created_at) VALUES (?, ?, ?)").run(profile, n, now).lastInsertRowid);
}

export function renamePlaylist(d: DatabaseSync, profile: number, id: number, name: unknown): boolean | string {
  const n = cleanName(name);
  if (!n) return "name required";
  return d.prepare("UPDATE playlists SET name = ? WHERE id = ? AND profile_id = ?").run(n, id, profile).changes > 0;
}

export const deletePlaylist = (d: DatabaseSync, profile: number, id: number) =>
  d.prepare("DELETE FROM playlists WHERE id = ? AND profile_id = ?").run(id, profile).changes > 0;

/** Playlist with its items in order (items the profile may not see, or that went missing, are left out). */
export function getPlaylist(d: DatabaseSync, profile: number, id: number) {
  const p = d.prepare("SELECT id, name FROM playlists WHERE id = ? AND profile_id = ?").get(id, profile) as { id: number; name: string } | undefined;
  if (!p) return undefined;
  const ids = (d.prepare("SELECT media_id FROM playlist_items WHERE playlist_id = ? ORDER BY pos").all(id) as { media_id: number }[]).map((r) => r.media_id);
  return { ...p, items: itemsByIds(d, ids, profile) };
}

/** Append items (ignoring ones already in the list and ids that are not media). Returns how many were added. */
export function addToPlaylist(d: DatabaseSync, profile: number, id: number, mediaIds: number[]): number | undefined {
  if (!owns(d, id, profile)) return undefined;
  let pos = (d.prepare("SELECT COALESCE(MAX(pos), -1) AS m FROM playlist_items WHERE playlist_id = ?").get(id) as { m: number }).m;
  const ins = d.prepare("INSERT OR IGNORE INTO playlist_items (playlist_id, media_id, pos) SELECT ?, id, ? FROM media WHERE id = ?");
  let n = 0;
  for (const m of mediaIds) if (Number.isInteger(m) && ins.run(id, pos + 1, m).changes) { pos++; n++; }
  return n;
}

export const removeFromPlaylist = (d: DatabaseSync, profile: number, id: number, mediaId: number) =>
  owns(d, id, profile) && d.prepare("DELETE FROM playlist_items WHERE playlist_id = ? AND media_id = ?").run(id, mediaId).changes > 0;

/** Reorder: `order` lists media ids; ones not mentioned keep their relative order after the listed ones. */
export function reorderPlaylist(d: DatabaseSync, profile: number, id: number, order: number[]): boolean {
  if (!owns(d, id, profile)) return false;
  const have = (d.prepare("SELECT media_id FROM playlist_items WHERE playlist_id = ? ORDER BY pos").all(id) as { media_id: number }[]).map((r) => r.media_id);
  const first = order.filter((m, i) => have.includes(m) && order.indexOf(m) === i);
  const upd = d.prepare("UPDATE playlist_items SET pos = ? WHERE playlist_id = ? AND media_id = ?");
  [...first, ...have.filter((m) => !first.includes(m))].forEach((m, i) => upd.run(i, id, m));
  return true;
}
