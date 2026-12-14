import type { DatabaseSync } from "node:sqlite";
import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { isPrivateHost } from "./logic/ssrf.js";
import { parseFeed } from "./logic/rss.js";

export function initPodcasts(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS podcasts (id INTEGER PRIMARY KEY, url TEXT UNIQUE NOT NULL, title TEXT NOT NULL, image TEXT, refreshed_at INTEGER);
    CREATE TABLE IF NOT EXISTS podcast_episodes (
      id INTEGER PRIMARY KEY, podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
      guid TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, pub INTEGER NOT NULL, duration REAL, desc TEXT NOT NULL DEFAULT '',
      UNIQUE (podcast_id, guid)
    );
    CREATE TABLE IF NOT EXISTS podcast_progress (
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      episode_id INTEGER NOT NULL REFERENCES podcast_episodes(id) ON DELETE CASCADE,
      pos REAL NOT NULL, duration REAL, PRIMARY KEY (profile_id, episode_id)
    );`);
  try { d.exec("ALTER TABLE podcast_progress ADD COLUMN updated INTEGER NOT NULL DEFAULT 0"); } catch { /* column exists */ }
}

/** Feeds and enclosures are arbitrary internet URLs: http(s) only, redirects followed by hand, and the address the socket actually connects to is
 *  validated inside the `lookup` hook, so a host cannot answer the check with a public IP and the connection with a private one (DNS rebinding). */
export function guardedGet(url: string, headers: Record<string, string> = {}, timeoutMs = 15_000, hops = 5, postBody?: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(url); } catch { return reject(new Error("bad URL")); }
    if (u.protocol !== "http:" && u.protocol !== "https:") return reject(new Error("only http(s) URLs"));
    if (isPrivateHost(u.hostname)) return reject(new Error("address not allowed")); // IP literals never reach the lookup hook
    const lookup: LookupFunction = (host, opts, cb) => {
      dnsLookup(host, { ...opts, all: true }, (err, addrs) => {
        const list = (addrs as unknown as { address: string; family: number }[] | undefined) ?? [];
        if (err || !list.length || list.some((a) => isPrivateHost(a.address))) return cb(new Error("address not allowed") as NodeJS.ErrnoException, "", 4);
        // Node's autoSelectFamily asks for every address (opts.all) and wants an array back; otherwise a single address.
        if (opts.all) return (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, list);
        cb(null, list[0].address, list[0].family);
      });
    };
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { method: postBody === undefined ? "GET" : "POST", headers, lookup, timeout: timeoutMs }, (res) => {
      const loc = res.headers.location;
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && loc && postBody === undefined) { // a POST (webhook) is never re-sent to another address
        res.resume();
        return hops > 0 ? guardedGet(new URL(loc, url).href, headers, timeoutMs, hops - 1).then(resolve, reject) : reject(new Error("too many redirects"));
      }
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v != null) h.set(k, Array.isArray(v) ? v.join(", ") : v);
      const status = res.statusCode ?? 502;
      const noBody = [204, 205, 304].includes(status);
      if (noBody) res.resume();
      resolve(new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream), { status, headers: h }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(postBody);
  });
}

/** Fetch the feed and upsert show + episodes. Returns the podcast id or an error text. */
export async function refreshPodcast(d: DatabaseSync, url: string): Promise<number | string> {
  let xml: string;
  try {
    const r = await guardedGet(url);
    if (!r.ok) return `feed answered ${r.status}`;
    xml = await r.text();
    if (xml.length > 10_000_000) return "feed too large";
  } catch (e) { return (e as Error).message; }
  const f = parseFeed(xml);
  if (typeof f === "string") return f;
  d.prepare("INSERT INTO podcasts (url, title, image, refreshed_at) VALUES (?, ?, ?, ?) ON CONFLICT(url) DO UPDATE SET title = excluded.title, image = excluded.image, refreshed_at = excluded.refreshed_at").run(url, f.title, f.image, Date.now());
  const id = Number((d.prepare("SELECT id FROM podcasts WHERE url = ?").get(url) as { id: number }).id);
  const ins = d.prepare("INSERT OR IGNORE INTO podcast_episodes (podcast_id, guid, title, url, pub, duration, desc) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const e of f.episodes.slice(0, 500)) ins.run(id, e.guid, e.title, e.url, e.pub, e.duration, e.desc);
  return id;
}
