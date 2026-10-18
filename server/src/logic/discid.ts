import { createHash } from "node:crypto";

export type Toc = { first: number; last: number; leadOut: number; offsets: number[] };

/** Parse `cdparanoia -Q` output. Offsets are in sectors with the 150-sector lead-in added, as MusicBrainz expects. */
export function parseToc(text: string): Toc | null {
  const rows = [...text.matchAll(/^\s*(\d+)\.\s+(\d+)\s+\[[^\]]*\]\s+(\d+)\s+\[/gm)].map((m) => ({ n: Number(m[1]), len: Number(m[2]), begin: Number(m[3]) }));
  if (!rows.length) return null;
  const end = rows[rows.length - 1];
  return { first: rows[0].n, last: end.n, leadOut: end.begin + end.len + 150, offsets: rows.map((r) => r.begin + 150) };
}

/** MusicBrainz disc ID: base64 (with . _ - for + / =) of the SHA-1 of the table of contents. */
export function discId(t: Toc): string {
  const hex = (n: number, w: number) => n.toString(16).toUpperCase().padStart(w, "0");
  let s = hex(t.first, 2) + hex(t.last, 2) + hex(t.leadOut, 8);
  for (let i = 0; i < 99; i++) s += hex(t.offsets[i - t.first + 1] !== undefined && i + 1 >= t.first && i + 1 <= t.last ? t.offsets[i + 1 - t.first] : 0, 8);
  return createHash("sha1").update(s).digest("base64").replace(/\+/g, ".").replace(/\//g, "_").replace(/=/g, "-");
}

export type Release = { album: string; artist: string; year: string; tracks: { n: number; title: string; artist: string }[] };

/** Pick the medium that carries this disc from a MusicBrainz discid lookup. */
export function parseRelease(json: any, id: string): Release | null {
  const credit = (c: any) => (c ?? []).map((a: any) => a.name + (a.joinphrase ?? "")).join("") || "";
  for (const r of json?.releases ?? []) {
    const m = (r.media ?? []).find((x: any) => (x.discs ?? []).some((d: any) => d.id === id));
    if (m) return { album: r.title, artist: credit(r["artist-credit"]), year: String(r.date ?? "").slice(0, 4),
      tracks: (m.tracks ?? []).map((t: any) => ({ n: t.position, title: t.title, artist: credit(t["artist-credit"]) || credit(r["artist-credit"]) })) };
  }
  return null;
}
