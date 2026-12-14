import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";

type Fetch = typeof fetch;

async function copyToDirectory(file: string, dir: string, keep: number): Promise<void> {
  await mkdir(dir, { recursive: true });
  const stage = await mkdtemp(join(dir, ".snapshot-"));
  const name = basename(file);
  try {
    const pending = join(stage, name);
    await copyFile(file, pending);
    await rename(pending, join(dir, name));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  const old = (await readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^library-\d{4}-\d{2}-\d{2}\.db$/.test(entry.name))
    .map(entry => entry.name).sort().slice(0, -keep);
  for (const name of old) await rm(join(dir, name), { force: true });
}

async function putSnapshot(file: string, putUrl: string, f: Fetch): Promise<void> {
  const url = new URL(putUrl);
  url.pathname = url.pathname.replace(/\/?$/, "/") + basename(file);
  const headers: Record<string, string> = { "content-type": "application/octet-stream" };
  if (url.username) {
    headers.authorization = "Basic " + Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64");
  }
  url.username = "";
  url.password = "";
  const response = await f(url, { method: "PUT", headers, body: await readFile(file) });
  if (!response.ok) throw new Error(`upload failed: HTTP ${response.status}`);
}

/** Tries each configured offsite destination and reports any failures after both attempts finish. */
export async function copyOffsite(file: string, o: { dir?: string; putUrl?: string; keep?: number }, f: Fetch = fetch): Promise<string[]> {
  const jobs: { name: string; transfer: Promise<void> }[] = [];
  if (o.dir) jobs.push({ name: "dir", transfer: copyToDirectory(file, o.dir, o.keep ?? 7) });
  if (o.putUrl) jobs.push({ name: "put", transfer: putSnapshot(file, o.putUrl, f) });
  const results = await Promise.allSettled(jobs.map(job => job.transfer));
  const done: string[] = [];
  const errors: string[] = [];
  for (const [i, result] of results.entries()) {
    const { name } = jobs[i];
    if (result.status === "fulfilled") done.push(name);
    else errors.push(`${name}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
  }
  if (errors.length) throw new Error(errors.join("; ") + (done.length ? "; copied offsite " + done.join(",") : ""));
  return done;
}

/** Dead-man's switch: GET the URL (healthchecks.io, Uptime Kuma push, ...). The monitor alerts when these stop arriving, which is the only way to learn the whole box is down. */
export async function heartbeat(url: string, ok: () => boolean, f: Fetch = fetch): Promise<boolean> {
  if (!ok()) return false; // stay silent when unhealthy so the monitor alerts
  try { return (await f(url, { signal: AbortSignal.timeout(10_000) })).ok; } catch { return false; }
}
