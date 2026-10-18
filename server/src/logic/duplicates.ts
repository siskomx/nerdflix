import { normalizeTitle } from "./title.js";

export interface Song { id: number; title: string; artist: string | null; duration: number | null; size: number; path: string }
export interface DupGroup { keep: Song; extras: Song[] }

const kbps = (s: Song) => (s.duration ? (s.size * 8) / s.duration : 0);

/**
 * Songs with the same artist + title and a duration within `tol` seconds are duplicates.
 * Keeps the highest bitrate (size/duration; larger size on a tie, lower id after that). Different versions (live, remix) differ in
 * title or length so they are not grouped. Songs without a duration are never grouped: they cannot be told apart safely.
 */
export function findDuplicates(songs: Song[], tol = 2): DupGroup[] {
  const buckets = new Map<string, Song[]>();
  for (const s of songs) {
    if (s.duration == null) continue;
    const k = normalizeTitle(s.artist ?? "") + "\u0000" + normalizeTitle(s.title);
    (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(s);
  }
  const out: DupGroup[] = [];
  for (const list of buckets.values()) {
    list.sort((a, b) => a.duration! - b.duration!);
    let run: Song[] = [];
    const flush = () => {
      if (run.length > 1) {
        const best = [...run].sort((a, b) => kbps(b) - kbps(a) || b.size - a.size || a.id - b.id)[0];
        out.push({ keep: best, extras: run.filter((s) => s !== best) });
      }
      run = [];
    };
    for (const s of list) { if (run.length && s.duration! - run[0].duration! > tol) flush(); run.push(s); }
    flush();
  }
  return out.sort((a, b) => normalizeTitle(a.keep.title).localeCompare(normalizeTitle(b.keep.title)));
}
