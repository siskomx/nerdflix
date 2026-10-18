export interface Candidate {
  id: number;
  type: string;
  genres: string[];
  collection?: string | null;
  year?: number | null;
  language?: string | null;
}

/** "More like this": rank library items by shared genres, same collection, nearby era. Same type only. */
export function similarTo<T extends Candidate>(item: Candidate, all: T[], limit = 12): T[] {
  const mine = new Set(item.genres);
  return all
    .filter((c) => c.id !== item.id && c.type === item.type)
    .map((c) => {
      let s = c.genres.filter((g) => mine.has(g)).length * 2;
      if (item.collection && c.collection === item.collection) s += 5;
      if (item.year && c.year && Math.abs(item.year - c.year) <= 5) s += 1;
      if (item.language && c.language === item.language) s += 0.5;
      return { c, s };
    })
    .filter((x) => x.s >= 2) // needs at least one shared genre (or collection) to count
    .sort((a, b) => b.s - a.s || a.c.id - b.c.id)
    .slice(0, limit)
    .map((x) => x.c);
}
