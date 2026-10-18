import { DatabaseSync } from "node:sqlite";
import { spawn, execFile, ChildProcess } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Remote shares the server mounts itself with rclone (read-only), so the rest of the code keeps reading plain folders. */
export type RemoteType = "smb" | "sftp" | "ftp" | "webdav" | "s3" | "http";
// Allowed fields per type; `secret` ones are obscured for rclone and never returned by the API. rclone option names are the keys.
const FIELDS: Record<RemoteType, { fields: string[]; secret: string[] }> = {
  smb: { fields: ["host", "user", "pass", "port", "domain"], secret: ["pass"] },
  sftp: { fields: ["host", "user", "pass", "port"], secret: ["pass"] },
  ftp: { fields: ["host", "user", "pass", "port"], secret: ["pass"] },
  webdav: { fields: ["url", "user", "pass", "vendor"], secret: ["pass"] },
  http: { fields: ["url"], secret: [] }, // a sharing app's folder, read through the agent relay
  s3: { fields: ["provider", "access_key_id", "secret_access_key", "endpoint", "region"], secret: [] },
};
export const REMOTE_TYPES = Object.keys(FIELDS) as RemoteType[];

export interface Remote { id: number; name: string; type: RemoteType; path: string }
export type RemoteStatus = "mounting" | "online" | "offline";

export function initRemotes(d: DatabaseSync): void {
  d.exec(`CREATE TABLE IF NOT EXISTS remotes (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, type TEXT NOT NULL,
    path TEXT NOT NULL DEFAULT '', cfg TEXT NOT NULL
  )`);
}

// --- credentials at rest: AES-256-GCM, key in the data dir (0600). ponytail: protects a leaked DB/backup, not a leaked data volume. ---
function key(dataDir: string): Buffer {
  const f = join(dataDir, "remotes.key");
  if (!existsSync(f)) writeFileSync(f, randomBytes(32), { mode: 0o600 });
  return readFileSync(f);
}
export function seal(dataDir: string, v: object): string {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key(dataDir), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(v), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}
export function unseal(dataDir: string, s: string): Record<string, string> {
  const b = Buffer.from(s, "base64"), c = createDecipheriv("aes-256-gcm", key(dataDir), b.subarray(0, 12));
  c.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([c.update(b.subarray(28)), c.final()]).toString("utf8"));
}

/** Validates a request body into the stored config (only known fields, strings, bounded). */
export function parseRemote(b: Record<string, unknown>): { name: string; type: RemoteType; path: string; cfg: Record<string, string> } | string {
  const name = typeof b.name === "string" ? b.name.trim().slice(0, 40) : "";
  if (!name) return "name required";
  if (!REMOTE_TYPES.includes(b.type as RemoteType)) return `type must be one of ${REMOTE_TYPES.join(", ")}`;
  const type = b.type as RemoteType, cfg: Record<string, string> = {};
  for (const f of FIELDS[type].fields) { const v = b[f]; if (typeof v === "string" && v.trim() && v.length < 500) cfg[f] = v.trim(); }
  const need = type === "webdav" || type === "http" ? "url" : type === "s3" ? "access_key_id" : "host";
  if (!cfg[need]) return `${need} required`;
  const path = typeof b.path === "string" ? b.path.trim().replace(/^\/+/, "") : "";
  if (path.includes("..") || path.length > 500) return "bad path";
  return { name, type, path, cfg };
}

export const listRemotes = (d: DatabaseSync) => d.prepare("SELECT id, name, type, path FROM remotes ORDER BY id").all() as unknown as Remote[];

/** Starts and stops `rclone mount` children, one per remote. Mount points live under `dir` (inside the container, not the media bind). */
export class Mounts {
  private procs = new Map<number, ChildProcess>();
  private state = new Map<number, RemoteStatus>();
  private errs = new Map<number, string>();
  constructor(private d: DatabaseSync, private dataDir: string, readonly dir: string, private rclone = process.env.RCLONE ?? "rclone") {
    mkdirSync(dir, { recursive: true });
  }
  mountPoint = (id: number) => join(this.dir, String(id));
  status = (id: number): { status: RemoteStatus; error?: string } => ({ status: this.state.get(id) ?? "offline", error: this.errs.get(id) });

  private env(r: Remote, cfg: Record<string, string>, obscured: Record<string, string>): NodeJS.ProcessEnv {
    const e: NodeJS.ProcessEnv = { ...process.env }, p = `RCLONE_CONFIG_R${r.id}_`;
    e[p + "TYPE"] = r.type;
    for (const [k, v] of Object.entries(cfg)) e[p + k.toUpperCase()] = FIELDS[r.type].secret.includes(k) ? obscured[k] : v;
    return e;
  }

  async mount(r: Remote): Promise<void> {
    await this.unmount(r.id);
    const cfg = unseal(this.dataDir, (this.d.prepare("SELECT cfg FROM remotes WHERE id = ?").get(r.id) as { cfg: string }).cfg);
    const obscured: Record<string, string> = {};
    for (const k of FIELDS[r.type].secret) if (cfg[k]) obscured[k] = (await run(this.rclone, ["obscure", cfg[k]])).stdout.trim();
    const mp = this.mountPoint(r.id);
    mkdirSync(mp, { recursive: true });
    this.state.set(r.id, "mounting"); this.errs.delete(r.id);
    const cache = join(this.dataDir, "rclone-cache");
    const p = spawn(this.rclone, ["mount", `R${r.id}:${r.path}`, mp, "--read-only", "--vfs-cache-mode", "full", "--vfs-cache-max-size", "2G",
      "--cache-dir", cache, "--dir-cache-time", "5m", "--no-modtime", "--contimeout", "15s", "--timeout", "30s", "--retries", "2"], { env: this.env(r, cfg, obscured), stdio: ["ignore", "ignore", "pipe"] });
    let log = "";
    p.stderr!.on("data", (c) => { log = (log + c).slice(-600); });
    p.on("error", (e) => { log = e.message; p.emit("exit"); }); // e.g. rclone not installed
    p.on("exit", () => { this.procs.delete(r.id); if (this.state.get(r.id) !== undefined) { this.state.set(r.id, "offline"); this.errs.set(r.id, log.trim().split("\n").pop() ?? "mount exited"); } });
    this.procs.set(r.id, p);
    for (let i = 0; i < 40; i++) { // wait up to ~20 s for the mount to answer
      if (!this.procs.has(r.id)) throw new Error(this.errs.get(r.id) || "mount failed");
      try { readdirSync(mp); if (await this.isMounted(mp)) { this.state.set(r.id, "online"); return; } } catch { /* not ready */ }
      await new Promise((ok) => setTimeout(ok, 500));
    }
    this.errs.set(r.id, log.trim().split("\n").pop() || "timed out waiting for the mount");
    await this.unmount(r.id);
    throw new Error(this.errs.get(r.id));
  }

  // ponytail: /proc/mounts is Linux-only, which is where the container runs.
  private async isMounted(mp: string): Promise<boolean> {
    try { return readFileSync("/proc/mounts", "utf8").split("\n").some((l) => l.split(" ")[1] === mp); } catch { return false; }
  }

  async unmount(id: number): Promise<void> {
    const p = this.procs.get(id);
    this.state.delete(id);
    if (p) { p.kill("SIGTERM"); await new Promise((ok) => { p.once("exit", ok); setTimeout(ok, 3000); }); }
    await run("fusermount3", ["-uz", this.mountPoint(id)]).catch(() => {});
  }

  /** At startup: mount everything, never blocking the server and never throwing. */
  mountAll(): void { for (const r of listRemotes(this.d)) this.mount(r).catch(() => {}); }
}

export function addRemote(d: DatabaseSync, dataDir: string, p: { name: string; type: RemoteType; path: string; cfg: Record<string, string> }): Remote | string {
  if (d.prepare("SELECT 1 FROM remotes WHERE name = ?").get(p.name)) return "a remote with that name exists";
  const id = Number(d.prepare("INSERT INTO remotes (name, type, path, cfg) VALUES (?, ?, ?, ?)").run(p.name, p.type, p.path, seal(dataDir, p.cfg)).lastInsertRowid);
  return { id, name: p.name, type: p.type, path: p.path };
}
export const deleteRemote = (d: DatabaseSync, id: number) => d.prepare("DELETE FROM remotes WHERE id = ?").run(id).changes > 0;
