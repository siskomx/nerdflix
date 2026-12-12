import { createHash, randomBytes } from "node:crypto";
import { db } from "./db.js";
import { getSetting, setSetting } from "./library.js";
import { buildApp } from "./app.js";
import { HlsManager, detectEncoder } from "./hls.js";
import { Tailscale } from "./tailscale.js";
import { Tunnel } from "./tunnel.js";
import { tmdbFetcher } from "./jobs.js";
import { existsSync } from "node:fs";
import { Mounts } from "./remotes.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backupDb } from "./dbbackup.js";
import { copyOffsite, heartbeat } from "./offsite.js";
import { createDirectController } from "./directctl.js";

const PORT = Number(process.env.PORT ?? 8080);
const DATA_DIR = process.env.DATA_DIR ?? "data";
const DIRECT_HOSTNAME = process.env.DIRECT_HOSTNAME, DIRECT_CF_TOKEN = process.env.DIRECT_CF_TOKEN, DIRECT_PORT = Number(process.env.DIRECT_PORT ?? 8443), DIRECT_PUBLIC_PORT = Number(process.env.DIRECT_PUBLIC_PORT || DIRECT_PORT); // listen on DIRECT_PORT inside the container; clients see DIRECT_PUBLIC_PORT (443 = no port in the address)

// Admin token: ADMIN_TOKEN wins; otherwise one is generated on first run and shown once. Only its SHA-256 is stored.
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
let adminTokenHash: string | undefined;
if (!process.env.ADMIN_TOKEN) {
  const legacy = getSetting(db, "admin_token"); // older databases kept the token in clear text: hash it and forget the original
  adminTokenHash = getSetting(db, "admin_token_hash") ?? (legacy ? sha(legacy) : undefined);
  if (!adminTokenHash) {
    const t = randomBytes(24).toString("base64url");
    adminTokenHash = sha(t);
    console.log(`
  FIRST RUN: admin token (shown once, sign in with it, then pair devices): ${t}
`);
  }
  setSetting(db, "admin_token_hash", adminTokenHash);
  db.prepare("DELETE FROM settings WHERE k = 'admin_token'").run();
}

const encoder = await detectEncoder(process.env.FFMPEG ?? "ffmpeg");
console.log(`video encoder for transcoding: ${encoder}`);

// Remote shares need rclone + FUSE; the Docker image ships the first and compose grants the second.
const remotesDir = process.env.REMOTES_DIR ?? (existsSync("/remotes") ? "/remotes" : undefined);
const mounts = remotesDir ? new Mounts(db, DATA_DIR, remotesDir) : undefined;

let app: Awaited<ReturnType<typeof buildApp>>["app"];
const direct = createDirectController({
  db, dataDir: DATA_DIR, port: DIRECT_PORT, publicPort: DIRECT_PUBLIC_PORT, getApp: () => app,
  env: { hostname: DIRECT_HOSTNAME, token: DIRECT_CF_TOKEN, staging: process.env.DIRECT_ACME_STAGING === "1", gateway: process.env.DIRECT_GATEWAY, portmap: process.env.DIRECT_PORTMAP !== "0", lanBase: process.env.PUBLIC_URL },
});
const tunnel = new Tunnel(PORT);
const tailscale = new Tailscale(PORT, DATA_DIR);
({ app } = await buildApp({
  tunnel,
  tailscale,
  mounts,
  db,
  mediaRoot: process.env.MEDIA_ROOT ?? "/media",
  webDir: resolve(process.env.WEB_DIR ?? "/web"), // @fastify/static refuses relative roots
  dataDir: DATA_DIR,
  adminToken: process.env.ADMIN_TOKEN,
  adminTokenHash,
  // "1" = trust X-Forwarded-For from any proxy (compose sidecars). Otherwise only from this machine, where the built-in tunnel and Tailscale run, so each visitor gets their own rate limit.
  trustProxy: process.env.TRUST_PROXY === "1" ? true : "127.0.0.1,::1",
  directCtl: direct,
  hls: new HlsManager({ baseDir: join(process.env.HLS_DIR || tmpdir(), "hmp-hls"), encoder, ffmpeg: process.env.FFMPEG }),
  ffmpeg: process.env.FFMPEG,
  rip: process.env.RIP_DIR ? { device: process.env.RIP_DEVICE ?? "/dev/cdrom", dir: process.env.RIP_DIR } : undefined,
  tmdb: process.env.TMDB_API_KEY ? tmdbFetcher(process.env.TMDB_API_KEY) : undefined,
  lanBase: process.env.PUBLIC_URL || undefined, // "" (unset in compose) must count as missing
  port: PORT,
  logger: true,
}));

await app.listen({ host: "0.0.0.0", port: PORT });
mounts?.mountAll();
// Bring back a tunnel an admin left running.
const tm = getSetting(db, "tunnel_mode");
if (tm === "quick" || tm === "token") tunnel.start(tm, tm === "token" ? getSetting(db, "cf_token") ?? undefined : undefined);
if (getSetting(db, "tailscale_on")) void tailscale.connect();
// Nightly copy of the database (kept in <data>/backups, newest 7). A failed backup is logged, never fatal.
// BACKUP_COPY_DIR (a mounted share) and/or BACKUP_PUT_URL (WebDAV-style PUT) get a copy too; the outcome is shown to the admin under /api/storage.
const backup = async () => {
  let last = "";
  try {
    const file = backupDb(db, join(DATA_DIR, "backups"));
    const sent = await copyOffsite(file, { dir: process.env.BACKUP_COPY_DIR, putUrl: process.env.BACKUP_PUT_URL });
    last = `ok ${new Date().toISOString()}${sent.length ? " + offsite " + sent.join(",") : " (local only)"}`;
  } catch (e) { last = `FAILED ${new Date().toISOString()}: ${e instanceof Error ? e.message : e}`; console.error("database backup failed:", e); }
  setSetting(db, "backup_last", last);
};
void backup(); setInterval(() => void backup(), 24 * 3600_000).unref();
// HEARTBEAT_URL: ping a dead-man's-switch monitor every 5 minutes while the database answers.
if (process.env.HEARTBEAT_URL) {
  const beat = () => void heartbeat(process.env.HEARTBEAT_URL!, () => { try { db.prepare("SELECT 1").get(); return true; } catch { return false; } });
  beat(); setInterval(beat, 300_000).unref();
}
// Direct access (docs/direct-access.md): started from the saved Settings, or DIRECT_HOSTNAME + DIRECT_CF_TOKEN.
direct.start();
process.on("exit", () => { tunnel.stop(); tailscale.stop(); });
