import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fs, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const COVER = /^(cover|folder|front|albumart|album)\.(jpe?g|png|webp)$/i;

/** Cover image file sitting next to the audio file (cover.jpg, folder.png, ...), if any. */
export const findCoverFile = (names: string[]) => names.find((n) => COVER.test(n));

const inflight = new Map<string, Promise<string | undefined>>();

/**
 * JPEG cover (max 500 px) for an audio file: the embedded picture first, else a cover file in the same folder. Cached in `cacheDir`
 * as `<id>.jpg`; a `<id>.none` marker remembers files that have no art so ffmpeg is not run again.
 */
export function coverFor(cacheDir: string, id: number, path: string, ffmpeg = "ffmpeg"): Promise<string | undefined> {
  const out = join(cacheDir, `${id}.jpg`), none = join(cacheDir, `${id}.none`);
  if (existsSync(out)) return Promise.resolve(out);
  if (existsSync(none)) return Promise.resolve(undefined);
  let p = inflight.get(out);
  if (!p) {
    p = (async () => {
      const scale = ["-vf", "scale='min(500,iw)':-2", "-frames:v", "1", "-q:v", "3"];
      const attempt = async (input: string, extra: string[]) => {
        const pending = join(cacheDir, `${randomUUID()}.tmp.jpg`);
        try {
          await run(ffmpeg, ["-y", "-hide_banner", "-loglevel", "error", "-i", input, ...extra, ...scale, pending], { timeout: 30_000 });
          if (!(await fs.stat(pending)).size) return false;
          await fs.rename(pending, out);
          return true;
        } catch { return false; }
        finally { await fs.rm(pending, { force: true }).catch(() => {}); }
      };
      if (await attempt(path, ["-map", "0:v:0", "-an"])) return out;
      let names: string[] = [];
      try { names = readdirSync(dirname(path)); } catch { /* folder gone */ }
      const file = findCoverFile(names);
      if (file && (await attempt(join(dirname(path), file), []))) return out;
      writeFileSync(none, "");
      return undefined;
    })().finally(() => inflight.delete(out));
    inflight.set(out, p);
  }
  return p;
}
