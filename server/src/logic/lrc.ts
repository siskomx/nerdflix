export interface LyricLine { t: number; text: string }
export interface Lyrics { synced: boolean; lines: LyricLine[] }

/**
 * Parses LRC text ("[mm:ss.xx] words", several stamps per line allowed, [offset:ms] honoured). Without any time stamp the text
 * is returned as plain lines (synced=false, t=0). Metadata tags like [ar:...] are dropped. Capped so a huge tag cannot bloat a response.
 */
export function parseLrc(src: string, maxLines = 2000): Lyrics {
  const stamp = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  let offset = 0;
  const lines: LyricLine[] = [];
  const plain: string[] = [];
  for (const raw of src.replace(/\r/g, "").split("\n")) {
    const off = /^\[offset:\s*(-?\d+)\s*\]/i.exec(raw);
    if (off) { offset = Number(off[1]) / 1000; continue; }
    if (/^\[[a-z]{2,}:[^\]]*\]\s*$/i.test(raw)) continue;
    const times = [...raw.matchAll(stamp)].map((m) => Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 10 ** m[3].length : 0));
    const text = raw.replace(stamp, "").trim();
    if (times.length) for (const t of times) lines.push({ t: Math.max(0, t + offset), text });
    else if (text) plain.push(text);
  }
  if (lines.length) return { synced: true, lines: lines.sort((a, b) => a.t - b.t).slice(0, maxLines) };
  return { synced: false, lines: plain.slice(0, maxLines).map((text) => ({ t: 0, text })) };
}
