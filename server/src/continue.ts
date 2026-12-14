import type { DatabaseSync } from "node:sqlite";
import { hiddenFrom } from "./libraries.js";

export interface ContinueExtra { type: "podcast" | "book"; id: number; title: string; sub: string; href: string; pct: number; at: number }

/** In-progress podcast episodes and books, newest first. They live outside `media`, so the Continue row merges them in. */
export function continueExtras(d: DatabaseSync, pid: number, limit = 10): ContinueExtra[] {
  const pods = d.prepare(`SELECT e.id, e.podcast_id, e.title, p.title AS pt, g.pos, g.duration, g.updated FROM podcast_progress g
    JOIN podcast_episodes e ON e.id = g.episode_id JOIN podcasts p ON p.id = e.podcast_id
    WHERE g.profile_id = ? AND g.pos >= 10 AND (g.duration IS NULL OR g.duration <= 0 OR g.pos < g.duration - 30) ORDER BY g.updated DESC LIMIT ?`).all(pid, limit) as any[];
  const books = d.prepare(`SELECT b.id, b.title, b.author, p.pct, p.updated FROM book_progress p JOIN books b ON b.id = p.book_id
    WHERE p.profile_id = ? AND b.missing = 0 AND p.pct > 0 AND p.pct < 0.98
    ${hiddenFrom(d, "b.path", pid)} ORDER BY p.updated DESC LIMIT ?`).all(pid, limit) as any[];
  return [
    ...pods.map((r): ContinueExtra => ({ type: "podcast", id: r.id, title: r.title, sub: r.pt, href: `#/podcast/${r.podcast_id}`, pct: r.duration > 0 ? r.pos / r.duration : 0, at: r.updated })),
    ...books.map((r): ContinueExtra => ({ type: "book", id: r.id, title: r.title, sub: r.author ?? "Book", href: `#/book/${r.id}`, pct: r.pct, at: r.updated })),
  ].sort((a, b) => b.at - a.at).slice(0, limit);
}

/** Drops one entry from the Continue row (resets the position; the title itself is untouched). */
export function dismissExtra(d: DatabaseSync, pid: number, type: string, id: number): boolean {
  if (type === "podcast") {
    return Number(d.prepare("DELETE FROM podcast_progress WHERE profile_id = ? AND episode_id = ?").run(pid, id).changes) > 0;
  }
  if (type === "book") {
    const visible = hiddenFrom(d, "b.path", pid);
    return Number(d.prepare(`DELETE FROM book_progress WHERE profile_id = ? AND book_id = ?
      AND EXISTS (SELECT 1 FROM books b WHERE b.id = book_progress.book_id${visible})`).run(pid, id).changes) > 0;
  }
  return false;
}
