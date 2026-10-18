export interface Span { start: number; stop: number }

/** True when adding `c` would need more tuners than the source has at some moment (spans touching end-to-start do not overlap). */
export function overbooked(existing: Span[], c: Span, tuners: number): boolean {
  const hits = existing.filter((e) => e.start < c.stop && e.stop > c.start);
  // The busiest instant is always the start of one of the overlapping spans (or of `c`).
  return [c.start, ...hits.map((h) => h.start)].some((t) =>
    t >= c.start && t < c.stop && hits.filter((h) => h.start <= t && h.stop > t).length + 1 > tuners);
}

/** Safe file name: "Title 2026-10-13 2000.mkv". */
export function recordingFile(title: string, start: number): string {
  const t = title.replace(/[\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Recording";
  const d = new Date(start), p = (n: number) => String(n).padStart(2, "0");
  return `${t} ${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}${p(d.getUTCMinutes())}.mkv`;
}

/** ffmpeg arguments: stream copy for `seconds`, then stop. Only network protocols for URLs so a provider playlist cannot read local files. */
export const recordArgs = (url: string, seconds: number, out: string) => [
  "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
  ...(/^https?:/i.test(url) ? ["-protocol_whitelist", "http,https,tcp,tls,crypto"] : []),
  "-i", url, "-map", "0:v:0?", "-map", "0:a?", "-sn", "-dn", "-c", "copy", "-t", String(Math.ceil(seconds)), out,
];
