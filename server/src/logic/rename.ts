import { basename, dirname, extname, join } from "node:path";

export interface RenameRow { id: number; path: string; season: number | null; episode: number | null }
export interface RenameStep { id: number; from: string; to: string; conflict?: boolean }

const clean = (s: string) => s.replace(/[<>:"/\|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");

/**
 * Names a group of files after their TMDB match, keeping each file in its own folder and extension:
 * movies "Title (Year).ext", episodes "Title - S01E02.ext". Files already named so are left out.
 * Two files wanting the same name are both flagged `conflict` and never applied.
 */
export function planRename(rows: RenameRow[], title: string, year: number | null): RenameStep[] {
  const t = clean(title);
  if (!t) return [];
  const steps = rows.map((r) => {
    const ext = extname(r.path);
    const name = r.season != null && r.episode != null
      ? `${t} - S${String(r.season).padStart(2, "0")}E${String(r.episode).padStart(2, "0")}`
      : year ? `${t} (${year})` : t;
    return { id: r.id, from: r.path, to: join(dirname(r.path), name + ext) } as RenameStep;
  });
  const seen = new Map<string, number>();
  for (const s of steps) seen.set(s.to, (seen.get(s.to) ?? 0) + 1);
  for (const s of steps) if ((seen.get(s.to) ?? 0) > 1) s.conflict = true;
  return steps.filter((s) => s.from !== s.to);
}

/** Companion files (subtitles, nfo, artwork) share the video's base name: "Film.2020.en.srt" follows "Film.2020.mkv". */
export const sidecarStem = (p: string) => basename(p, extname(p));
