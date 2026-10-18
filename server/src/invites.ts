import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Invite links: one code lets a new person (up to `max_uses` devices) join as a given profile. Only the code's hash is stored. */
export function initInvites(d: DatabaseSync) {
  d.exec(`CREATE TABLE IF NOT EXISTS invites (
    id INTEGER PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    label TEXT NOT NULL DEFAULT '', expires INTEGER NOT NULL, max_uses INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
  )`);
  if (!(d.prepare("PRAGMA table_info(devices)").all() as { name: string }[]).some((c) => c.name === "invite_id"))
    d.exec("ALTER TABLE devices ADD COLUMN invite_id INTEGER");
}

export function createInvite(d: DatabaseSync, o: { profileId: number; label?: string; hours?: number; maxUses?: number }, now = Date.now()) {
  if (!d.prepare("SELECT 1 FROM profiles WHERE id = ?").get(o.profileId)) return undefined;
  const code = randomBytes(18).toString("base64url");
  const hours = Math.min(720, Math.max(1, Math.floor(Number(o.hours)) || 72)), maxUses = Math.min(10, Math.max(1, Math.floor(Number(o.maxUses)) || 1));
  const id = Number(d.prepare("INSERT INTO invites (code_hash, profile_id, label, expires, max_uses, created) VALUES (?, ?, ?, ?, ?, ?)")
    .run(sha(code), o.profileId, String(o.label ?? "").slice(0, 60), now + hours * 3_600_000, maxUses, now).lastInsertRowid);
  return { id, code, expires: now + hours * 3_600_000, maxUses };
}

export const listInvites = (d: DatabaseSync) => d.prepare(
  "SELECT i.id, i.label, i.profile_id profileId, p.name profile, i.expires, i.max_uses maxUses, i.uses FROM invites i JOIN profiles p ON p.id = i.profile_id ORDER BY i.id DESC").all();

/** Revoking also signs out the devices that joined through the invite. */
export function revokeInvite(d: DatabaseSync, id: number): boolean {
  d.prepare("DELETE FROM devices WHERE invite_id = ?").run(id);
  return d.prepare("DELETE FROM invites WHERE id = ?").run(id).changes > 0;
}

/** Turns a valid code into a device token for the invite's profile; undefined for unknown, expired or used-up codes (no way to tell which). */
export function redeemInvite(d: DatabaseSync, code: string, name: string, now = Date.now()): { token: string } | undefined {
  const inv = d.prepare("SELECT id, profile_id, expires, max_uses, uses FROM invites WHERE code_hash = ?").get(sha(code)) as { id: number; profile_id: number; expires: number; max_uses: number; uses: number } | undefined;
  if (!inv || inv.expires <= now || inv.uses >= inv.max_uses) return undefined;
  const token = randomBytes(32).toString("base64url");
  d.prepare("INSERT INTO devices (name, token_hash, created_at, profile_id, invite_id) VALUES (?, ?, ?, ?, ?)").run(name.slice(0, 60) || "invited device", sha(token), now, inv.profile_id, inv.id);
  d.prepare("UPDATE invites SET uses = uses + 1 WHERE id = ?").run(inv.id);
  return { token };
}
