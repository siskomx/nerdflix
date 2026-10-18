import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getSetting, setSetting } from "./library.js";

/** `profile` is the profile whose history, watchlist and restrictions apply to this request. */
/** `root` = the admin token itself; a device an admin promoted is an admin too (`id`) but cannot promote others. */
export type Principal = { kind: "admin"; profile: number; root?: boolean; id?: number } | { kind: "manager"; id: number; profile: number } | { kind: "device"; id: number; profile: number };

const sha = (s: string) => createHash("sha256").update(s).digest();
const eq = (a: string, b: string) => timingSafeEqual(sha(a), sha(b)); // hash first: equal length, no length leak

const PAIR_TTL_MS = 5 * 60_000;
const MAX_PENDING = 20;

interface Pending { pollHash: Buffer; name: string; expires: number; token?: string }

/** The admin secret is given either as the token itself (env, tests) or as {hash}: its SHA-256 hex, which is all the database keeps. */
export function createAuth(db: DatabaseSync, admin: string | { hash: string }, now: () => number = Date.now) {
  const adminHash = typeof admin === "string" ? sha(admin) : Buffer.from(admin.hash, "hex");
  db.exec(`CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen INTEGER
  )`);
  if (!(db.prepare("PRAGMA table_info(devices)").all() as { name: string }[]).some((c) => c.name === "profile_id"))
    db.exec("ALTER TABLE devices ADD COLUMN profile_id INTEGER NOT NULL DEFAULT 1");
  if (!(db.prepare("PRAGMA table_info(devices)").all() as { name: string }[]).some((c) => c.name === "admin"))
    db.exec("ALTER TABLE devices ADD COLUMN admin INTEGER NOT NULL DEFAULT 0");

  // Devices paired to the Admin profile used to need a separate promotion; do it once for the ones already paired (new ones are approved as admin; the role can still be lowered).
  if (!getSetting(db, "devices_admin_migrated")) { db.exec("UPDATE devices SET admin = 1 WHERE admin = 0 AND profile_id = 1"); setSetting(db, "devices_admin_migrated", "1"); }

  let streamKey = getSetting(db, "stream_key");
  if (!streamKey) setSetting(db, "stream_key", (streamKey = randomBytes(32).toString("hex")));

  // ponytail: pending pairings live in memory (5 min TTL), lost on restart; that is fine for a short-lived handshake.
  const pending = new Map<string, Pending>();
  const sweep = () => { for (const [c, p] of pending) if (p.expires <= now()) pending.delete(c); };

  return {
    /** Device asks to pair. `pollSecret` is returned only to it; the code alone cannot collect the token. */
    startPairing(name: string) {
      sweep();
      if (pending.size >= MAX_PENDING) throw new Error("too many pending pairings");
      let code: string;
      do code = String(randomInt(0, 1_000_000)).padStart(6, "0"); while (pending.has(code));
      const pollSecret = randomBytes(16).toString("hex");
      pending.set(code, { pollHash: sha(pollSecret), name: name.slice(0, 60) || "device", expires: now() + PAIR_TTL_MS });
      return { code, pollSecret, expiresInSec: PAIR_TTL_MS / 1000 };
    },

    /** Already-trusted principal approves a code: issues the device token (stored hashed, handed over once on poll). */
    approve(code: string, profile = 1, admin = false): { name: string } | undefined {
      sweep();
      const p = pending.get(code);
      if (!p || p.token) return undefined;
      p.token = randomBytes(32).toString("base64url");
      db.prepare("INSERT INTO devices (name, token_hash, created_at, profile_id, admin) VALUES (?, ?, ?, ?, ?)").run(p.name, sha(p.token).toString("hex"), now(), profile, admin ? 1 : 0);
      return { name: p.name };
    },

    /** Same answer for "unknown code" and "wrong secret" so codes cannot be probed. */
    poll(code: string, pollSecret: string): { status: "pending" } | { status: "approved"; token: string } | { status: "expired" } {
      sweep();
      const p = pending.get(code);
      if (!p || !timingSafeEqual(p.pollHash, sha(pollSecret))) return { status: "expired" };
      if (!p.token) return { status: "pending" };
      pending.delete(code);
      return { status: "approved", token: p.token };
    },

    authenticate(token: string | undefined): Principal | undefined {
      if (!token) return undefined;
      if (timingSafeEqual(sha(token), adminHash)) return { kind: "admin", profile: 1, root: true };
      const row = db.prepare("SELECT id, profile_id, admin FROM devices WHERE token_hash = ?").get(sha(token).toString("hex")) as { id: number; profile_id: number; admin: number } | undefined;
      if (!row) return undefined;
      db.prepare("UPDATE devices SET last_seen = ? WHERE id = ?").run(now(), row.id);
      if (row.admin === 2) return { kind: "manager", id: row.id, profile: 1 }; // library manager: content tools, no security/infrastructure
      return row.admin ? { kind: "admin", profile: 1, id: row.id } : { kind: "device", id: row.id, profile: row.profile_id };
    },

    devices: () => db.prepare("SELECT id, name, created_at, last_seen, profile_id, admin FROM devices ORDER BY id").all(),
    setProfile: (id: number, profile: number) => db.prepare("UPDATE devices SET profile_id = ? WHERE id = ?").run(profile, id).changes > 0,
    setRole: (id: number, role: "admin" | "manager" | "device") => db.prepare("UPDATE devices SET admin = ? WHERE id = ?").run(role === "admin" ? 1 : role === "manager" ? 2 : 0, id).changes > 0,
    revoke: (id: number) => db.prepare("DELETE FROM devices WHERE id = ?").run(id).changes > 0,

    /** Short-lived signed stream URL parts so <video>/ExoPlayer need no header and tokens stay out of URLs. */
    signStream(id: number, ttlSec = 6 * 3600) {
      const exp = Math.floor(now() / 1000) + ttlSec;
      return { exp, sig: createHmac("sha256", streamKey!).update(`${id}.${exp}`).digest("base64url") };
    },
    verifyStream(id: number, exp: number, sig: string): boolean {
      if (!Number.isFinite(exp) || exp < now() / 1000) return false;
      const want = createHmac("sha256", streamKey!).update(`${id}.${exp}`).digest("base64url");
      return eq(sig, want);
    },
  };
}
export type Auth = ReturnType<typeof createAuth>;
