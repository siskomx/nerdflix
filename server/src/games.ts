import { DatabaseSync } from "node:sqlite";
import { readdirSync, statSync } from "node:fs";
import { basename, extname, join, sep } from "node:path";
import { hiddenFrom, inCategory } from "./libraries.js";

// File extension -> EmulatorJS core. Only unambiguous extensions: .zip/.bin/.iso could be anything, so they are not scanned.
export const SYSTEMS: Record<string, { core: string; name: string }> = {
  ".nes": { core: "nes", name: "NES" }, ".sfc": { core: "snes", name: "SNES" }, ".smc": { core: "snes", name: "SNES" },
  ".gb": { core: "gb", name: "Game Boy" }, ".gbc": { core: "gb", name: "Game Boy Color" }, ".gba": { core: "gba", name: "Game Boy Advance" },
  ".md": { core: "segaMD", name: "Mega Drive" }, ".gen": { core: "segaMD", name: "Mega Drive" }, ".smd": { core: "segaMD", name: "Mega Drive" },
  ".sms": { core: "segaMS", name: "Master System" }, ".gg": { core: "segaGG", name: "Game Gear" },
  ".n64": { core: "n64", name: "Nintendo 64" }, ".z64": { core: "n64", name: "Nintendo 64" }, ".v64": { core: "n64", name: "Nintendo 64" },
  ".nds": { core: "nds", name: "Nintendo DS" }, ".pce": { core: "pce", name: "PC Engine" }, ".a26": { core: "atari2600", name: "Atari 2600" },
};
export const MAX_STATE = 32 << 20;

export function initGames(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS games (
      id INTEGER PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      ext TEXT NOT NULL,
      size INTEGER NOT NULL,
      added_at INTEGER NOT NULL,
      missing INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS game_states (
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      data BLOB NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY (profile_id, game_id)
    );`);
}

export function scanGames(root: string, d: DatabaseSync, now = Date.now()): number {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && extname(e.name).toLowerCase() in SYSTEMS);
  const up = d.prepare(`INSERT INTO games (path, title, ext, size, added_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET title=excluded.title, ext=excluded.ext, size=excluded.size, missing=0`);
  const pre = root.endsWith(sep) ? root : root + sep;
  d.exec("BEGIN");
  try {
    d.prepare("UPDATE games SET missing = 1 WHERE substr(path, 1, ?) = ?").run(pre.length, pre);
    for (const e of files) {
      const path = join(e.parentPath, e.name), ext = extname(e.name).toLowerCase();
      up.run(path, basename(e.name, extname(e.name)).replace(/\s*[([].*$/, "").trim() || basename(e.name, ext), ext, statSync(path).size, now); // "Game (USA) [!]" -> "Game"
    }
    d.exec("COMMIT");
  } catch (e) { d.exec("ROLLBACK"); throw e; }
  return files.length;
}

export interface GameRow { id: number; path: string; title: string; ext: string; has_state: number }
const SELECT = "SELECT g.id, g.path, g.title, g.ext, (s.game_id IS NOT NULL) AS has_state FROM games g LEFT JOIN game_states s ON s.game_id = g.id AND s.profile_id = ? WHERE g.missing = 0";
export const listGames = (d: DatabaseSync, profile: number, cat?: number) => d.prepare(`${SELECT}${inCategory("g.path", cat)}${hiddenFrom(d, "g.path", profile)} ORDER BY lower(g.title)`).all(profile) as unknown as GameRow[];
export const getGame = (d: DatabaseSync, profile: number, id: number) => d.prepare(`${SELECT}${hiddenFrom(d, "g.path", profile)} AND g.id = ?`).get(profile, id) as GameRow | undefined;
export function loadState(d: DatabaseSync, profile: number, id: number): Uint8Array | undefined {
  if (!getGame(d, profile, id)) return undefined;
  return (d.prepare("SELECT data FROM game_states WHERE profile_id = ? AND game_id = ?").get(profile, id) as { data: Uint8Array } | undefined)?.data;
}
export function saveState(d: DatabaseSync, profile: number, id: number, data: Buffer, now = Date.now()): boolean {
  if (!getGame(d, profile, id)) return false;
  d.prepare(`INSERT INTO game_states (profile_id, game_id, data, updated) VALUES (?, ?, ?, ?)
    ON CONFLICT(profile_id, game_id) DO UPDATE SET data=excluded.data, updated=excluded.updated`).run(profile, id, data, now);
  return true;
}
