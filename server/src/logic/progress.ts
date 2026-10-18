export const WATCHED_AT = 0.9; // fraction of the runtime that counts as "watched"
export const RESUME_MIN_SEC = 10; // below this, resume offers nothing

export const isWatched = (pos: number, duration: number) => duration > 0 && pos / duration >= WATCHED_AT;

/** A saved position worth offering "Resume" for. */
export const isResumable = (pos: number, duration: number) => pos >= RESUME_MIN_SEC && !isWatched(pos, duration);

/** Clamp client-supplied numbers; reject nonsense. */
export function cleanProgress(pos: unknown, duration: unknown): { pos: number; duration: number } | undefined {
  const p = Number(pos), d = Number(duration);
  if (!Number.isFinite(p) || !Number.isFinite(d) || p < 0 || d <= 0 || d > 48 * 3600) return undefined;
  return { pos: Math.min(p, d), duration: d };
}
