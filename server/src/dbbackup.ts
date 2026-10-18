import { mkdirSync, readdirSync, rmSync, statfsSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** Copies the live database to `<dir>/library-YYYY-MM-DD.db` (consistent snapshot, safe while serving) and keeps the newest `keep`. */
export function backupDb(db: DatabaseSync, dir: string, keep = 7, now = new Date()): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `library-${now.toISOString().slice(0, 10)}.db`);
  rmSync(file, { force: true }); // VACUUM INTO refuses to overwrite
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const old = readdirSync(dir).filter((n) => /^library-\d{4}-\d{2}-\d{2}\.db$/.test(n)).sort().slice(0, -keep);
  for (const n of old) rmSync(join(dir, n), { force: true });
  return file;
}

export interface Space { path: string; totalGb: number; freeGb: number; usedPct: number }

/** Free space of the filesystem holding `path` (null when it cannot be read). */
export function space(path: string): Space | null {
  try {
    if (!existsSync(path)) return null;
    const s = statfsSync(path), total = s.blocks * s.bsize, free = s.bavail * s.bsize;
    return { path, totalGb: +(total / 1e9).toFixed(1), freeGb: +(free / 1e9).toFixed(1), usedPct: total ? Math.round((1 - free / total) * 100) : 0 };
  } catch { return null; }
}
