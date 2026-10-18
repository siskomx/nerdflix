import { demuxer } from "./logic/demuxer.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { FP_RATE, FRAME_SEC, commonRun, fingerprint } from "./logic/fingerprint.js";

const run = promisify(execFile);
const INTRO_WINDOW = 480, CREDITS_WINDOW = 300, MIN_SEC = 15, MAX_SEC = 180;

/** Mono 8 kHz PCM of the first `secs` seconds (or the last, when `fromEnd`). Empty when ffmpeg fails. */
export async function extractPcm(ffmpeg: string, path: string, secs: number, fromEnd: boolean): Promise<Int16Array> {
  try {
    const { stdout } = await run(ffmpeg, ["-v", "error", "-nostdin", ...(fromEnd ? ["-sseof", `-${secs}`] : []), ...demuxer(path), "-i", path, ...(fromEnd ? [] : ["-t", String(secs)]),
      "-vn", "-sn", "-ac", "1", "-ar", String(FP_RATE), "-f", "s16le", "-"], { encoding: "buffer", maxBuffer: 64 << 20, timeout: 120_000 });
    return new Int16Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length - (stdout.length % 2)));
  } catch { return new Int16Array(0); }
}

interface Ep { id: number; path: string; duration: number }

/**
 * Finds intros and end credits by comparing the audio of neighbouring episodes of a season: what they share is the intro (start of the
 * file) or the credits (end of the file). Existing markers (chapters, hand-set) are never replaced. Returns how many markers were added.
 */
export async function detectMarkers(d: DatabaseSync, ffmpeg: string, pcm: (path: string, secs: number, fromEnd: boolean) => Promise<Int16Array> = (p, s, e) => extractPcm(ffmpeg, p, s, e)): Promise<{ seasons: number; intros: number; credits: number }> {
  const seasons = d.prepare(`SELECT show_key, season FROM media WHERE kind = 'video' AND missing = 0 AND season IS NOT NULL AND show_key IS NOT NULL AND duration > 600
    GROUP BY show_key, season HAVING count(*) >= 2`).all() as { show_key: string; season: number }[];
  const has = d.prepare("SELECT 1 FROM markers WHERE media_id = ? AND kind = ?");
  const ins = d.prepare("INSERT OR IGNORE INTO markers (media_id, kind, start, end) VALUES (?, ?, ?, ?)");
  const out = { seasons: seasons.length, intros: 0, credits: 0 };
  for (const s of seasons) {
    const eps = d.prepare("SELECT id, path, duration FROM media WHERE kind = 'video' AND missing = 0 AND show_key = ? AND season = ? AND duration > 600 ORDER BY episode, id").all(s.show_key, s.season) as unknown as Ep[];
    for (const [kind, secs] of [["intro", INTRO_WINDOW], ["credits", CREDITS_WINDOW]] as const) {
      if (eps.every((e) => has.get(e.id, kind))) continue;
      const fromEnd = kind === "credits", fps = new Map<number, Uint8Array>();
      const fp = async (e: Ep) => { if (!fps.has(e.id)) fps.set(e.id, fingerprint(await pcm(e.path, secs, fromEnd))); return fps.get(e.id)!; };
      for (let i = 0; i < eps.length; i++) {
        const e = eps[i];
        if (has.get(e.id, kind)) continue;
        for (const o of [eps[i + 1], eps[i - 1]]) { // next episode first, the previous one for the last episode
          if (!o) continue;
          const r = commonRun(await fp(e), await fp(o), Math.round(MIN_SEC / FRAME_SEC));
          if (!r || r.length * FRAME_SEC > MAX_SEC) continue;
          const base = fromEnd ? Math.max(0, e.duration - secs) : 0;
          const start = base + r.a * FRAME_SEC, end = Math.min(e.duration, start + r.length * FRAME_SEC);
          ins.run(e.id, kind, Math.round(start * 10) / 10, Math.round(end * 10) / 10);
          out[kind === "intro" ? "intros" : "credits"]++;
          break;
        }
      }
    }
  }
  return out;
}
