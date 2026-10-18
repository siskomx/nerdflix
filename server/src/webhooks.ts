// Admin-defined webhooks: a JSON POST to each registered URL when something happens.
// Targets must be public: the URL is checked when saved, and the address the socket really connects to is checked again at send time (guardedGet).
import { DatabaseSync } from "node:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { guardedGet } from "./podcasts.js";
import { isPrivateHost } from "./logic/ssrf.js";
import type { NowPlaying, Playing } from "./logic/limits.js";

export const EVENTS = ["item.added", "playback.start", "playback.stop"] as const;
export type WebhookEvent = (typeof EVENTS)[number];
export type Sender = (url: string, body: string, headers: Record<string, string>) => Promise<number>;

export interface Webhook { id: number; url: string; events: string; last_status: string | null }

export function initWebhooks(d: DatabaseSync): void {
  d.exec(`CREATE TABLE IF NOT EXISTS webhooks (
    id INTEGER PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL, secret TEXT NOT NULL, last_status TEXT
  );`);
}

export function addWebhook(d: DatabaseSync, url: unknown, events: unknown): { id: number; secret: string } | string {
  let u: URL;
  try { u = new URL(String(url)); } catch { return "url must be a full http(s) address"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "url must be http or https";
  if (isPrivateHost(u.hostname)) return "url must point to a public host (local and LAN addresses are not allowed)";
  const list = events === undefined ? [...EVENTS] : events;
  if (!Array.isArray(list) || !list.length || list.some((e) => !(EVENTS as readonly string[]).includes(e))) return `events must be a list of: ${EVENTS.join(", ")}`;
  const secret = randomBytes(24).toString("hex");
  const id = Number(d.prepare("INSERT INTO webhooks (url, events, secret) VALUES (?, ?, ?)").run(u.href, list.join(","), secret).lastInsertRowid);
  return { id, secret };
}

export const listWebhooks = (d: DatabaseSync) => d.prepare("SELECT id, url, events, last_status FROM webhooks ORDER BY id").all() as unknown as Webhook[];
export const deleteWebhook = (d: DatabaseSync, id: number) => d.prepare("DELETE FROM webhooks WHERE id = ?").run(id).changes > 0;

const realSend: Sender = async (url, body, headers) => (await guardedGet(url, headers, 5000, 0, body)).status;

/** Fire-and-forget: one attempt per hook, no retries, the outcome is kept as last_status. The body is signed: X-HMP-Signature = hex HMAC-SHA256 with the hook's secret. */
export function emit(d: DatabaseSync, event: WebhookEvent, data: unknown, send: Sender = realSend, now = Date.now()): Promise<void> {
  const rows = d.prepare("SELECT id, url, events, secret FROM webhooks").all() as unknown as { id: number; url: string; events: string; secret: string }[];
  const body = JSON.stringify({ event, time: new Date(now).toISOString(), data });
  return Promise.all(rows.filter((r) => r.events.split(",").includes(event)).map(async (r) => {
    let status: string;
    try { status = String(await send(r.url, body, { "content-type": "application/json", "user-agent": "Nerdflix-Webhook", "x-hmp-event": event, "x-hmp-signature": createHmac("sha256", r.secret).update(body).digest("hex") })); }
    catch (e) { status = (e as Error).message.slice(0, 80); }
    d.prepare("UPDATE webhooks SET last_status = ? WHERE id = ?").run(status, r.id);
  })).then(() => undefined);
}

/** Playback has no explicit "stop" message: a player that stops reporting expires from NowPlaying. This notices the expiry (polled, so up to ~2.5 minutes late). */
export function watchStops(playing: NowPlaying, onStop: (p: Playing) => void, everyMs = 30_000): { tick(): void; close(): void } {
  let prev = new Map<string, Playing>();
  const tick = () => {
    const cur = new Map(playing.active().map((p) => [p.key, { ...p }]));
    for (const [k, p] of prev) { const c = cur.get(k); if (!c || c.mediaId !== p.mediaId) onStop(p); }
    prev = cur;
  };
  const t = setInterval(tick, everyMs);
  t.unref();
  return { tick, close: () => clearInterval(t) };
}
