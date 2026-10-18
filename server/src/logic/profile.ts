/** Content restrictions of a profile. `maxRating` is a movie/TV certification; `types` null = everything. */
export type LibType = "movies" | "shows" | "music";
export interface Restrictions { kids: boolean; maxRating: string | null; types: LibType[] | null; hide?: string } // hide: SQL fragment for other profiles' private libraries

export const OPEN: Restrictions = { kids: false, maxRating: null, types: null };

// Lowest to highest. Movie (MPAA) and TV ratings share one ladder so a single cap works for both.
const LADDER = [["TV-Y", "G", "TV-G"], ["TV-Y7"], ["PG", "TV-PG"], ["PG-13", "TV-14"], ["R", "TV-MA"], ["NC-17"]];
const RANK = new Map(LADDER.flatMap((names, i) => names.map((n) => [n, i] as const)));
export const RATINGS = [...RANK.keys()];

/** Certifications allowed under a cap. Unrated or unknown titles are never allowed (they are simply not in the list). */
export const allowedRatings = (max: string): string[] => {
  const cap = RANK.get(max);
  return cap == null ? [] : RATINGS.filter((r) => RANK.get(r)! <= cap);
};

/** SQL fragment (leading " AND ") limiting `media m` rows to what the profile may see. Values come from fixed whitelists. */
export function visibleSql(r: Restrictions): string {
  const out: string[] = [];
  if (r.types) {
    if (!r.types.includes("movies")) out.push("NOT (m.kind = 'video' AND m.season IS NULL)");
    if (!r.types.includes("shows")) out.push("m.season IS NULL");
    if (!r.types.includes("music")) out.push("m.kind <> 'audio'");
  }
  if (r.maxRating) out.push(`(m.kind = 'audio' OR m.certification IN (${allowedRatings(r.maxRating).map((x) => `'${x}'`).join(",") || "''"}))`);
  return (out.length ? ` AND ${out.join(" AND ")}` : "") + (r.hide ?? "");
}

const TYPES = ["movies", "shows", "music"];
/** Avatar picture ids; web/avatars.js draws them (keep the two lists in step). */
export const AVATARS = ["sol", "jaguar", "aguila", "serpiente", "calavera", "maiz", "nopal", "colibri", "piramide", "greca"];
/** Validate a profile body from the API; returns accepted fields or an error string. */
export function parseProfile(b: unknown): { name?: string; kids?: boolean; maxRating?: string | null; types?: LibType[] | null; avatar?: string | null } | string {
  if (!b || typeof b !== "object") return "body must be an object";
  const o = b as Record<string, unknown>, out: ReturnType<typeof parseProfile> & object = {};
  if (o.name !== undefined) { if (typeof o.name !== "string" || !o.name.trim() || o.name.length > 40) return "bad name"; out.name = o.name.trim(); }
  if (o.kids !== undefined) { if (typeof o.kids !== "boolean") return "bad kids"; out.kids = o.kids; }
  if (o.maxRating !== undefined) { if (o.maxRating !== null && !RANK.has(o.maxRating as string)) return "bad maxRating"; out.maxRating = o.maxRating as string | null; }
  if (o.avatar !== undefined) { if (o.avatar !== null && !AVATARS.includes(o.avatar as string)) return "bad avatar"; out.avatar = o.avatar as string | null; }
  if (o.types !== undefined) {
    if (o.types !== null && !(Array.isArray(o.types) && o.types.every((t) => TYPES.includes(t as string)))) return "bad types";
    out.types = o.types as LibType[] | null;
  }
  return out;
}
