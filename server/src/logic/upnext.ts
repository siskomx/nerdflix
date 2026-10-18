export interface Episode {
  id: number;
  season: number;
  episode: number;
}

export interface Marker {
  kind: "intro" | "credits";
  start: number; // seconds
  end: number;
}

/** Episode that follows `currentId` in season/episode order, or undefined at the end of the series. */
export function getUpNext(episodes: Episode[], currentId: number): Episode | undefined {
  const sorted = [...episodes].sort((a, b) => a.season - b.season || a.episode - b.episode);
  const i = sorted.findIndex((e) => e.id === currentId);
  return i < 0 ? undefined : sorted[i + 1];
}

/**
 * What the player should offer at `pos` seconds: skip an intro (jump to its end),
 * or for credits jump to the end of the item so up-next can start.
 * `duration` is the item length; credits with end past it are clamped.
 */
export function resolveSkip(markers: Marker[], pos: number, duration: number): { kind: Marker["kind"]; to: number } | undefined {
  const m = markers.find((m) => pos >= m.start && pos < m.end && m.end > m.start);
  return m && { kind: m.kind, to: Math.min(m.end, duration) };
}
