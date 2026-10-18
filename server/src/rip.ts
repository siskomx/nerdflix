// CD ripping on the server host: cdparanoia reads the disc, ffmpeg writes tagged FLAC, MusicBrainz names the tracks.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { discId, parseRelease, parseToc, type Release, type Toc } from "./logic/discid.js";

const run = promisify(execFile);
export const safeName = (s: string) => s.replace(/[\/:*?"<>|\x00-\x1f]/g, "_").replace(/^\.+/, "_").trim().slice(0, 120) || "Unknown";

export type Disc = { toc: Toc; id: string; release: Release | null };
export type RipStatus = { running: boolean; done: number; total: number; dir: string | null; error: string | null };
export const ripStatus: RipStatus = { running: false, done: 0, total: 0, dir: null, error: null };

export async function readDisc(device: string, lookup = mbLookup): Promise<Disc> {
  let out: string;
  try { const r = await run("cdparanoia", ["-Q", "-d", device], { timeout: 30_000 }); out = r.stdout + r.stderr; }
  catch (e: any) { out = (e.stdout ?? "") + (e.stderr ?? ""); } // cdparanoia prints the table on stderr and may exit non-zero
  const toc = parseToc(out);
  if (!toc) throw new Error("no audio disc found in the drive");
  const id = discId(toc);
  return { toc, id, release: await lookup(id).catch(() => null) };
}

async function mbLookup(id: string): Promise<Release | null> {
  const r = await fetch(`https://musicbrainz.org/ws/2/discid/${encodeURIComponent(id)}?fmt=json&inc=artist-credits+recordings`, {
    headers: { "user-agent": "Nerdflix/0.1 ( self-hosted )" }, signal: AbortSignal.timeout(10_000) });
  return r.ok ? parseRelease(await r.json(), id) : null;
}

/** Rip every track to <root>/Artist/Album/NN Title.flac. One rip at a time; progress is in ripStatus. */
export async function ripDisc(device: string, root: string, disc: Disc, tmp: string, ffmpeg = "ffmpeg"): Promise<void> {
  if (ripStatus.running) throw new Error("a rip is already running");
  const rel = disc.release, nums = disc.toc.offsets.map((_, i) => disc.toc.first + i);
  const dir = join(root, safeName(rel?.artist || "Unknown Artist"), safeName(rel?.album || `Disc ${disc.id}`));
  Object.assign(ripStatus, { running: true, done: 0, total: nums.length, dir, error: null });
  try {
    mkdirSync(dir, { recursive: true });
    for (const n of nums) {
      const t = rel?.tracks.find((x) => x.n === n), title = t?.title || `Track ${n}`, wav = join(tmp, `rip-${process.pid}-${n}.wav`);
      try {
        await run("cdparanoia", ["-q", "-d", device, String(n), wav], { timeout: 15 * 60_000 });
        await run(ffmpeg, ["-v", "error", "-nostdin", "-y", "-i", wav, "-map_metadata", "-1",
          "-metadata", `title=${title}`, "-metadata", `artist=${t?.artist || rel?.artist || ""}`, "-metadata", `album=${rel?.album || ""}`,
          "-metadata", `date=${rel?.year || ""}`, "-metadata", `track=${n}/${disc.toc.last}`, "-c:a", "flac", join(dir, `${String(n).padStart(2, "0")} ${safeName(title)}.flac`)], { timeout: 5 * 60_000 });
      } finally { rmSync(wav, { force: true }); }
      ripStatus.done++;
    }
  } catch (e) { ripStatus.error = (e as Error).message; throw e; } finally { ripStatus.running = false; }
}
