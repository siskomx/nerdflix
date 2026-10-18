export interface Chapter { title: string; start: number; end: number }
export interface MarkerRow { kind: "intro" | "credits"; start: number; end: number }

const INTRO = /^(intro(duction)?|opening|op)\b/i;
const CREDITS = /^(end credits|credits|ending|outro|ed)\b/i;

/** Derive skip markers from chapter titles (first match per kind wins). */
export function chaptersToMarkers(chapters: Chapter[]): MarkerRow[] {
  const out: MarkerRow[] = [];
  for (const [kind, re] of [["intro", INTRO], ["credits", CREDITS]] as const) {
    const c = chapters.find((c) => c.end > c.start && re.test(c.title.trim()));
    if (c) out.push({ kind, start: c.start, end: c.end });
  }
  return out;
}

/** Parse `ffprobe -show_chapters -print_format json` output. */
export function parseFfprobeChapters(json: string): Chapter[] {
  const j = JSON.parse(json) as { chapters?: { start_time?: string; end_time?: string; tags?: { title?: string } }[] };
  return (j.chapters ?? []).map((c) => ({ title: c.tags?.title ?? "", start: Number(c.start_time), end: Number(c.end_time) }))
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end));
}
