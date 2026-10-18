import { normalizeTitle } from "./title.js";
import { titleSimilarity } from "./fuzzy.js";

export interface TmdbResult {
  id: number;
  title?: string; // movies
  name?: string; // tv
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  overview?: string;
}

const MIN_SCORE = 0.8;

export interface Person { name: string; role: string; photo?: string; id?: number }
export interface Meta {
  title?: string; // the TMDB title: movies show it instead of a junk file name
  tagline?: string;
  overview?: string;
  rating?: number; // 0-10
  votes?: number;
  language?: string;
  certification?: string;
  collection?: string;
  genres: string[];
  poster?: string;
  backdrop?: string;
  runtimeMin?: number;
  cast: Person[];
  crew: Person[];
  studios: { name: string; logo?: string }[];
}

export interface TmdbDetails {
  title?: string; name?: string;
  release_date?: string; first_air_date?: string;
  tagline?: string; overview?: string; vote_average?: number; vote_count?: number; original_language?: string;
  genres?: { name: string }[]; poster_path?: string | null; backdrop_path?: string | null;
  runtime?: number; episode_run_time?: number[];
  belongs_to_collection?: { name: string } | null;
  production_companies?: { name: string; logo_path?: string | null }[];
  credits?: { cast?: { id?: number; name: string; character?: string; profile_path?: string | null; order?: number }[]; crew?: { id?: number; name: string; job?: string; profile_path?: string | null }[] };
  release_dates?: { results?: { iso_3166_1: string; release_dates?: { certification?: string }[] }[] };
  content_ratings?: { results?: { iso_3166_1: string; rating?: string }[] };
}

const CREW_JOBS = new Set(["Director", "Writer", "Screenplay", "Producer", "Original Music Composer"]);

/** Pick the content rating for `country` (falls back to US). Empty strings are "not rated" and skipped. */
function certification(d: TmdbDetails, country: string): string | undefined {
  const movie = d.release_dates?.results;
  const pick = (c: string) => {
    const m = movie?.find((r) => r.iso_3166_1 === c)?.release_dates?.map((x) => x.certification).find(Boolean);
    return m ?? d.content_ratings?.results?.find((r) => r.iso_3166_1 === c)?.rating ?? undefined;
  };
  return pick(country) || pick("US") || undefined;
}

/** Normalize a TMDB `/movie/{id}` or `/tv/{id}` response (with credits + release_dates/content_ratings appended). */
export function parseDetails(d: TmdbDetails, country = "US"): Meta {
  const crew: Person[] = [];
  const seen = new Set<string>();
  for (const c of d.credits?.crew ?? []) {
    if (!c.job || !CREW_JOBS.has(c.job)) continue;
    const k = `${c.name}|${c.job}`;
    if (seen.has(k) || crew.length >= 12) continue;
    seen.add(k);
    crew.push({ name: c.name, role: c.job, photo: c.profile_path ?? undefined, id: c.id });
  }
  return {
    title: d.title || "",
    tagline: d.tagline || undefined,
    overview: d.overview || undefined,
    rating: d.vote_average ? Math.round(d.vote_average * 10) / 10 : undefined,
    votes: d.vote_count || undefined,
    language: d.original_language || undefined,
    certification: certification(d, country),
    collection: d.belongs_to_collection?.name,
    genres: (d.genres ?? []).map((g) => g.name),
    poster: d.poster_path ?? undefined,
    backdrop: d.backdrop_path ?? undefined,
    runtimeMin: d.runtime || d.episode_run_time?.[0] || undefined,
    cast: [...(d.credits?.cast ?? [])].sort((a, b) => (a.order ?? 99) - (b.order ?? 99)).slice(0, 15)
      .map((c) => ({ name: c.name, role: c.character ?? "", photo: c.profile_path ?? undefined, id: c.id })),
    crew,
    studios: (d.production_companies ?? []).map((c) => ({ name: c.name, logo: c.logo_path ?? undefined })),
  };
}

/** Best search hit for a parsed file name, or undefined when nothing is close enough (better no metadata than wrong). */
export function pickBest(results: TmdbResult[], title: string, year?: number): TmdbResult | undefined {
  const want = normalizeTitle(title);
  let best: { r: TmdbResult; s: number } | undefined;
  for (const r of results) {
    let s = titleSimilarity(want, normalizeTitle(r.title ?? r.name ?? ""));
    const y = Number((r.release_date ?? r.first_air_date ?? "").slice(0, 4));
    if (year && y) s += y === year ? 0.1 : -0.15;
    if (s >= MIN_SCORE && (!best || s > best.s)) best = { r, s };
  }
  return best?.r;
}
