import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { overbooked, recordArgs, recordingFile } from "./logic/recordings.js";

export type RecStatus = "scheduled" | "recording" | "done" | "failed" | "cancelled";
export interface Recording { id: number; channelId: number; channel: string; title: string; start: number; stop: number; status: RecStatus; error: string | null; ruleId: number | null; file: string | null }
export interface RuleOpts { keep: number | null; padBefore: number; padAfter: number; deleteWatched: boolean }
export interface Rule extends RuleOpts { id: number; channelId: number; channel: string | null; title: string }

/** Clamps untrusted rule settings: keep 1-100 or all, padding 0-60 min (seconds). */
export function parseRuleOpts(b: Record<string, unknown> | undefined): RuleOpts {
  const n = (v: unknown, max: number) => { const x = Math.floor(Number(v)); return Number.isFinite(x) ? Math.min(max, Math.max(0, x)) : 0; };
  return { keep: Number(b?.keep) >= 1 ? n(b?.keep, 100) : null, padBefore: n(b?.padBefore, 3600), padAfter: n(b?.padAfter, 3600), deleteWatched: b?.deleteWatched === true };
}

export function initRecordings(d: DatabaseSync) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS recording_rules (id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL, title TEXT NOT NULL, UNIQUE (channel_id, title));
    CREATE TABLE IF NOT EXISTS recordings (
      id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL, channel TEXT NOT NULL, title TEXT NOT NULL,
      start INTEGER NOT NULL, stop INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'scheduled', error TEXT, rule_id INTEGER, file TEXT,
      UNIQUE (channel_id, start)
    );
  `);
  for (const c of ["keep INTEGER", "pad_before INTEGER NOT NULL DEFAULT 0", "pad_after INTEGER NOT NULL DEFAULT 0", "delete_watched INTEGER NOT NULL DEFAULT 0"])
    if (!(d.prepare("PRAGMA table_info(recording_rules)").all() as { name: string }[]).some((x) => x.name === c.split(" ")[0])) d.exec(`ALTER TABLE recording_rules ADD COLUMN ${c}`);
  d.prepare("UPDATE recordings SET status = 'failed', error = 'the server stopped during the recording' WHERE status = 'recording'").run();
}

const rec = (r: Record<string, unknown>): Recording => ({ id: r.id as number, channelId: r.channel_id as number, channel: r.channel as string, title: r.title as string, start: r.start as number, stop: r.stop as number, status: r.status as RecStatus, error: (r.error as string | null) ?? null, ruleId: (r.rule_id as number | null) ?? null, file: (r.file as string | null) ?? null });
export const listRecordings = (d: DatabaseSync) => d.prepare("SELECT * FROM recordings ORDER BY start DESC LIMIT 500").all().map(rec);
export const listRules = (d: DatabaseSync): Rule[] => (d.prepare("SELECT r.id, r.channel_id channelId, c.name channel, r.title, r.keep, r.pad_before padBefore, r.pad_after padAfter, r.delete_watched = 1 deleteWatched FROM recording_rules r LEFT JOIN live_channels c ON c.id = r.channel_id ORDER BY r.title").all() as unknown as Rule[]).map((r) => ({ ...r, deleteWatched: !!r.deleteWatched }));
export const deleteRule = (d: DatabaseSync, id: number) => d.prepare("DELETE FROM recording_rules WHERE id = ?").run(id).changes > 0;
export const addRule = (d: DatabaseSync, channelId: number, title: string, o: RuleOpts) => {
  d.prepare(`INSERT INTO recording_rules (channel_id, title, keep, pad_before, pad_after, delete_watched) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (channel_id, title) DO UPDATE SET keep = excluded.keep, pad_before = excluded.pad_before, pad_after = excluded.pad_after, delete_watched = excluded.delete_watched`)
    .run(channelId, title, o.keep, o.padBefore, o.padAfter, o.deleteWatched ? 1 : 0);
  return (d.prepare("SELECT id FROM recording_rules WHERE channel_id = ? AND title = ?").get(channelId, title) as { id: number }).id;
};

/** Tuners the channel's source has: its own limit, else the server-wide default. */
function tuners(d: DatabaseSync, channelId: number, dflt: number): number | undefined {
  const r = d.prepare("SELECT s.max_conn m FROM live_channels c JOIN live_sources s ON s.id = c.source_id WHERE c.id = ?").get(channelId) as { m: number | null } | undefined;
  return r ? (r.m ?? dflt) : undefined;
}

export type AddResult = Recording | "no channel" | "no tuners" | "duplicate";
type Booking = Pick<Recording, "channelId" | "title" | "start" | "stop">;
export function addRecording(d: DatabaseSync, o: Booking & { ruleId?: number; padBefore?: number; padAfter?: number }, dflt: number): AddResult {
  o = { ...o, start: o.start - (o.padBefore ?? 0) * 1000, stop: o.stop + (o.padAfter ?? 0) * 1000 };
  const n = tuners(d, o.channelId, dflt);
  if (n === undefined) return "no channel";
  if (d.prepare("SELECT 1 FROM recordings WHERE channel_id = ? AND start = ?").get(o.channelId, o.start)) return "duplicate";
  const busy = d.prepare(`SELECT r.start, r.stop FROM recordings r JOIN live_channels c ON c.id = r.channel_id
    WHERE r.status IN ('scheduled','recording') AND c.source_id = (SELECT source_id FROM live_channels WHERE id = ?)`).all(o.channelId) as { start: number; stop: number }[];
  if (overbooked(busy, o, n)) return "no tuners";
  const name = (d.prepare("SELECT name FROM live_channels WHERE id = ?").get(o.channelId) as { name: string }).name;
  const id = Number(d.prepare("INSERT INTO recordings (channel_id, channel, title, start, stop, rule_id) VALUES (?, ?, ?, ?, ?, ?)").run(o.channelId, name, o.title, o.start, o.stop, o.ruleId ?? null).lastInsertRowid);
  return rec(d.prepare("SELECT * FROM recordings WHERE id = ?").get(id) as Record<string, unknown>);
}

/** A rejected initial booking must leave the series configuration unchanged. */
export function addSeriesRecording(d: DatabaseSync, booking: Booking, options: RuleOpts, dflt: number): AddResult {
  d.exec("BEGIN IMMEDIATE");
  try {
    const ruleId = addRule(d, booking.channelId, booking.title, options);
    const result = addRecording(d, { ...booking, ruleId, padBefore: options.padBefore, padAfter: options.padAfter }, dflt);
    d.exec(typeof result === "object" ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    d.exec("ROLLBACK");
    throw error;
  }
}

/** Series rule: schedules every upcoming guide entry (next 7 days) on the rule's channel with the same title. Conflicts are skipped, not errors. */
export function expandRules(d: DatabaseSync, dflt: number, now = Date.now()): number {
  let added = 0;
  for (const r of d.prepare("SELECT * FROM recording_rules").all() as { id: number; channel_id: number; title: string; pad_before: number; pad_after: number }[]) {
    const ev = d.prepare(`SELECT e.start, e.stop FROM live_channels c JOIN live_epg e ON e.source_id = c.source_id AND e.epg_id = c.epg_id
      WHERE c.id = ? AND lower(e.title) = lower(?) AND e.start > ? AND e.start < ? ORDER BY e.start`).all(r.channel_id, r.title, now, now + 7 * 86_400_000) as { start: number; stop: number }[];
    for (const e of ev) if (typeof addRecording(d, { channelId: r.channel_id, title: r.title, start: e.start, stop: e.stop, ruleId: r.id, padBefore: r.pad_before, padAfter: r.pad_after }, dflt) === "object") added++;
  }
  return added;
}

/** Applies retention: finished recordings of a rule beyond its "keep newest N", and watched ones when the rule says so. Removes file, library item and list entry. */
export function prune(d: DatabaseSync, dir: string): number {
  const drop = (r: { id: number; file: string | null }) => {
    if (r.file) { const path = join(dir, r.file); rmSync(path, { force: true }); d.prepare("DELETE FROM media WHERE path = ?").run(path); }
    d.prepare("DELETE FROM recordings WHERE id = ?").run(r.id);
  };
  let n = 0;
  for (const rule of d.prepare("SELECT id, keep, delete_watched dw FROM recording_rules").all() as { id: number; keep: number | null; dw: number }[]) {
    const done = d.prepare("SELECT id, file FROM recordings WHERE rule_id = ? AND status = 'done' ORDER BY start DESC").all(rule.id) as { id: number; file: string | null }[];
    const old = new Set(rule.keep ? done.slice(rule.keep) : []);
    if (rule.dw) for (const r of done) if (r.file && d.prepare("SELECT 1 FROM progress p JOIN media m ON m.id = p.media_id WHERE m.path = ? AND p.watched = 1").get(join(dir, r.file))) old.add(r);
    for (const r of old) { drop(r); n++; }
  }
  return n;
}

export interface RecorderDeps {
  db: DatabaseSync; dir: string; ffmpeg: string;
  /** Stream URL for ffmpeg, or an error text. */
  resolve: (channelId: number) => Promise<{ url: string; sourceId: number } | string | undefined>;
  /** Viewers currently using tuners of this source. */
  viewers: (sourceId: number) => number;
  dflt: number;
  /** Called after a recording finished so the file joins the library. */
  onDone: () => void;
}

/** Starts due recordings and tracks the ffmpeg processes. Call tick() every few seconds. */
export class Recorder {
  private procs = new Map<number, ChildProcess>();
  private starting = new Set<number>();
  constructor(private o: RecorderDeps) {}

  async tick(now = Date.now()): Promise<void> {
    const d = this.o.db;
    expandRules(d, this.o.dflt, now);
    prune(d, this.o.dir);
    d.prepare("UPDATE recordings SET status = 'failed', error = 'missed: the recording never started' WHERE status = 'scheduled' AND stop <= ?").run(now);
    const due = d.prepare("SELECT * FROM recordings WHERE status = 'scheduled' AND start <= ? AND stop > ? ORDER BY start").all(now, now).map(rec);
    for (const r of due) if (!this.starting.has(r.id)) { this.starting.add(r.id); try { await this.begin(r, now); } finally { this.starting.delete(r.id); } }
  }

  private fail(id: number, why: string) { this.o.db.prepare("UPDATE recordings SET status = 'failed', error = ? WHERE id = ?").run(why, id); }

  private async begin(r: Recording, now: number) {
    const d = this.o.db, src = await this.o.resolve(r.channelId);
    if (src === undefined) return this.fail(r.id, "the channel no longer exists");
    if (typeof src === "string") return this.fail(r.id, src);
    const n = tuners(d, r.channelId, this.o.dflt) ?? this.o.dflt;
    const srcOf = d.prepare("SELECT c.source_id s FROM recordings x JOIN live_channels c ON c.id = x.channel_id WHERE x.id = ?");
    const running = [...this.procs.keys()].filter((id) => (srcOf.get(id) as { s: number } | undefined)?.s === src.sourceId).length;
    if (running + this.o.viewers(src.sourceId) >= n) return; // tuners are in use: stay scheduled, try again next tick until the end time
    try { mkdirSync(this.o.dir, { recursive: true }); } catch { return this.fail(r.id, "the media folder is read-only: set MEDIA_MODE=rw to record"); } // not at boot: a read-only media mount must not stop the server
    const file = recordingFile(r.title, r.start);
    const out = join(this.o.dir, file);
    d.prepare("UPDATE recordings SET status = 'recording', file = ? WHERE id = ?").run(file, r.id);
    const p = spawn(this.o.ffmpeg, recordArgs(src.url, (r.stop - now) / 1000, out), { stdio: ["ignore", "ignore", "ignore"] });
    this.procs.set(r.id, p);
    p.on("close", () => {
      this.procs.delete(r.id);
      const cur = (d.prepare("SELECT status FROM recordings WHERE id = ?").get(r.id) as { status: string } | undefined)?.status;
      if (cur !== "recording") return; // cancelled
      if (existsSync(out) && statSync(out).size > 0) { d.prepare("UPDATE recordings SET status = 'done' WHERE id = ?").run(r.id); prune(d, this.o.dir); this.o.onDone(); }
      else this.fail(r.id, "no signal from the channel");
    });
    p.on("error", () => this.fail(r.id, "ffmpeg could not start"));
  }

  /** Cancels a scheduled or running recording (a running one keeps what was captured). */
  cancel(id: number): boolean {
    const ok = this.o.db.prepare("UPDATE recordings SET status = 'cancelled' WHERE id = ? AND status IN ('scheduled','recording')").run(id).changes > 0;
    this.procs.get(id)?.kill("SIGINT");
    return ok;
  }

  stopAll() { for (const p of this.procs.values()) p.kill("SIGINT"); }
}
