import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

type Fetch = typeof fetch;

/**
 * Sends a finished backup file somewhere that survives this disk: a mounted folder (BACKUP_COPY_DIR, e.g. a NAS or cloud-synced share)
 * and/or an HTTP PUT target (BACKUP_PUT_URL, e.g. WebDAV/Nextcloud; `https://user:pass@host/dir/` works). Returns what it did; throws if a target failed.
 */
export async function copyOffsite(file: string, o: { dir?: string; putUrl?: string; keep?: number }, f: Fetch = fetch): Promise<string[]> {
  const done: string[] = [], name = basename(file);
  if (o.dir) {
    mkdirSync(o.dir, { recursive: true });
    copyFileSync(file, join(o.dir, name));
    for (const n of readdirSync(o.dir).filter((n) => /^library-\d{4}-\d{2}-\d{2}\.db$/.test(n)).sort().slice(0, -(o.keep ?? 7))) rmSync(join(o.dir, n), { force: true });
    done.push("dir");
  }
  if (o.putUrl) {
    const u = new URL(o.putUrl.replace(/\/?$/, "/") + name); // fetch refuses credentials in the URL, so move them to a header
    const headers: Record<string, string> = { "content-type": "application/octet-stream" };
    if (u.username) { headers.authorization = "Basic " + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64"); u.username = ""; u.password = ""; }
    const r = await f(u, { method: "PUT", headers, body: readFileSync(file) });
    if (!r.ok) throw new Error(`upload failed: HTTP ${r.status}`);
    done.push("put");
  }
  return done;
}

/** Dead-man's switch: GET the URL (healthchecks.io, Uptime Kuma push, ...). The monitor alerts when these stop arriving, which is the only way to learn the whole box is down. */
export async function heartbeat(url: string, ok: () => boolean, f: Fetch = fetch): Promise<boolean> {
  if (!ok()) return false; // stay silent when unhealthy so the monitor alerts
  try { return (await f(url, { signal: AbortSignal.timeout(10_000) })).ok; } catch { return false; }
}
