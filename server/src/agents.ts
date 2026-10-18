import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { PassThrough, type Readable } from "node:stream";
import type { DatabaseSync } from "node:sqlite";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Agents: a desktop app on a member's network that dials OUT to this server (no inbound port, no VPN) and answers requests for it:
 * their HDHomeRun (transcoded on their PC to save upload bandwidth) and, later, folders. Only the token's hash is stored.
 */
export function initAgents(d: DatabaseSync) {
  d.exec(`CREATE TABLE IF NOT EXISTS agents (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, last_seen INTEGER
  )`);
}

export function createAgent(d: DatabaseSync, name: string, now = Date.now()): { id: number; token: string } | undefined {
  const n = name.trim().slice(0, 60);
  if (!n) return undefined;
  const token = "hmpa_" + randomBytes(32).toString("base64url");
  const id = Number(d.prepare("INSERT INTO agents (name, token_hash, created) VALUES (?, ?, ?)").run(n, sha(token), now).lastInsertRowid);
  return { id, token };
}

export const agentByToken = (d: DatabaseSync, token: string | undefined): { id: number; name: string } | undefined =>
  token ? (d.prepare("SELECT id, name FROM agents WHERE token_hash = ?").get(sha(token)) as { id: number; name: string } | undefined) : undefined;

export const agentName = (d: DatabaseSync, id: number) => (d.prepare("SELECT name FROM agents WHERE id = ?").get(id) as { name: string } | undefined)?.name;

/** Removing an agent also removes the live sources that point at it (their channels go with them). */
export function deleteAgent(d: DatabaseSync, id: number): boolean {
  d.prepare("DELETE FROM live_sources WHERE url LIKE ?").run(`%/agent-relay/%/${id}/%`);
  return d.prepare("DELETE FROM agents WHERE id = ?").run(id).changes > 0;
}

export interface Job { id: string; path: string; method?: string; range?: string }
/** `meta` carries the few headers a file answer needs (size, range, modified time); the agent sends them as JSON in x-meta. */
export interface Meta { length?: number; range?: string; modified?: string }
export interface Reply { status: number; type: string; body: Readable; meta: Meta }

const ONLINE_MS = 45_000;

/**
 * In-memory switchboard. The server asks for a path (`request`); the agent collects the job by long-polling (`poll`) and answers by streaming
 * the response body back (`answer`). Nothing here touches the network, so it is tested with a fake agent.
 */
export class AgentHub {
  private queues = new Map<number, Job[]>();
  private waiters = new Map<number, (j: Job | undefined) => void>();
  private pending = new Map<string, { agent: number; resolve: (r: Reply) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private seen = new Map<number, number>();
  constructor(private now: () => number = Date.now, private startMs = 15_000) {}

  online(agent: number): boolean { return this.now() - (this.seen.get(agent) ?? 0) < ONLINE_MS; }

  /** The agent waits here for work; resolves undefined after `waitMs` so the agent polls again (keeps proxies from timing the request out). */
  poll(agent: number, waitMs = 25_000, signal?: AbortSignal): Promise<Job | undefined> {
    this.seen.set(agent, this.now());
    const q = this.queues.get(agent);
    if (q?.length) return Promise.resolve(q.shift());
    this.waiters.get(agent)?.(undefined); // a second poller replaces the first
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.waiters.delete(agent); resolve(undefined); }, waitMs);
      const w = (j: Job | undefined) => { clearTimeout(t); signal?.removeEventListener("abort", gone); if (this.waiters.get(agent) === w) this.waiters.delete(agent); resolve(j); };
      const gone = () => w(undefined); // the agent hung up: do not keep the handler (and server shutdown) waiting
      signal?.addEventListener("abort", gone, { once: true });
      this.waiters.set(agent, w);
    });
  }

  /** Ask the agent for `path`. Rejects if it does not start answering within `startMs` (agent offline, busy or the device is down). */
  request(agent: number, path: string, opt: { method?: string; range?: string } = {}): Promise<Reply & { cancel: () => void }> {
    if (!this.online(agent)) return Promise.reject(new Error("the sharing app is offline"));
    const id = randomBytes(12).toString("hex"), job: Job = { id, path, ...opt };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); this.drop(agent, id); reject(new Error("the sharing app did not answer")); }, this.startMs);
      this.pending.set(id, { agent, reject, timer, resolve: (r) => resolve({ ...r, cancel: () => r.body.destroy() }) });
      const w = this.waiters.get(agent);
      if (w) w(job); else this.queues.set(agent, [...(this.queues.get(agent) ?? []), job]);
    });
  }

  private drop(agent: number, id: string) { const q = this.queues.get(agent); if (q) this.queues.set(agent, q.filter((j) => j.id !== id)); }

  /** The agent starts answering job `id`; `src` is the response body as it arrives. False if the job is unknown, taken back or belongs to another agent. */
  answer(agent: number, id: string, status: number, type: string, src: Readable, meta: Meta = {}): boolean {
    const p = this.pending.get(id);
    if (!p || p.agent !== agent) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    const body = new PassThrough();
    src.on("error", (e) => body.destroy(e)).on("close", () => { if (!src.readableEnded) body.destroy(); });
    body.on("close", () => { if (!src.destroyed) src.destroy(); }); // the viewer left: tell the agent to stop (its upload fails, it stops ffmpeg)
    src.pipe(body);
    p.resolve({ status, type, body, meta });
    return true;
  }
}

export const newRelayKey = () => randomBytes(32).toString("hex");

export const sameKey = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
