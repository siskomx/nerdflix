import { DatabaseSync } from "node:sqlite";
import { accessSync, constants, existsSync, readdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { planRename, RenameStep, sidecarStem } from "./logic/rename.js";

export interface RenamePreview extends RenameStep { problem?: "read-only" | "exists" | "conflict" }

/** The rename plan for every file in the same movie/show group as `id`, with a note on any that cannot be done. */
export function renamePreview(d: DatabaseSync, id: number, title: string, year: number | null): RenamePreview[] | undefined {
  const r = d.prepare("SELECT season, show_key, year FROM media WHERE id = ?").get(id) as { season: number | null; show_key: string; year: number | null } | undefined;
  if (!r) return undefined;
  const rows = d.prepare("SELECT id, path, season, episode FROM media WHERE kind = 'video' AND missing = 0 AND show_key = ? AND (season IS NOT NULL) = ? AND year IS ?")
    .all(r.show_key, r.season != null ? 1 : 0, r.year) as { id: number; path: string; season: number | null; episode: number | null }[];
  return planRename(rows, title, year).map((s) => {
    let problem: RenamePreview["problem"];
    if (s.conflict) problem = "conflict";
    else if (existsSync(s.to)) problem = "exists";
    else { try { accessSync(dirname(s.from), constants.W_OK); } catch { problem = "read-only"; } }
    return problem ? { ...s, problem } : s;
  });
}

/** Renames the files that have no problem, moves their sidecars along and updates the database. Always the caller's explicit choice. */
export function applyRename(d: DatabaseSync, steps: RenamePreview[]): { renamed: number; skipped: { id: number; reason: string }[] } {
  let renamed = 0;
  const skipped: { id: number; reason: string }[] = [];
  const upd = d.prepare("UPDATE media SET path = ? WHERE id = ? AND path = ?");
  const indexed = d.prepare("SELECT 1 FROM media WHERE path = ?");
  for (const s of steps) {
    if (s.problem) { skipped.push({ id: s.id, reason: s.problem }); continue; }
    if (existsSync(s.to)) { skipped.push({ id: s.id, reason: "exists" }); continue; }
    try {
      d.exec("BEGIN IMMEDIATE");
      let moved = false;
      try {
        if (upd.run(s.to, s.id, s.from).changes !== 1) throw new Error("could not update the library");
        renameSync(s.from, s.to);
        moved = true;
        d.exec("COMMIT");
      } catch (error) {
        try { d.exec("ROLLBACK"); } finally {
          if (moved) {
            if (existsSync(s.from)) throw new Error("could not restore the file because its original path now exists", { cause: error });
            renameSync(s.to, s.from);
          }
        }
        throw error;
      }
    } catch (error) {
      skipped.push({ id: s.id, reason: (error as Error).message });
      continue;
    }
    renamed++;
    const dir = dirname(s.from), oldStem = sidecarStem(s.from), newStem = sidecarStem(s.to);
    try {
      for (const f of readdirSync(dir)) {
        if (!f.startsWith(oldStem + ".")) continue;
        const from = join(dir, f), to = join(dir, newStem + f.slice(oldStem.length));
        if (!indexed.get(from) && !existsSync(to)) {
          try { renameSync(from, to); } catch { /* a sidecar that will not move is not fatal */ }
        }
      }
    } catch { /* the media file and its catalog row were already updated */ }
  }
  return { renamed, skipped };
}
