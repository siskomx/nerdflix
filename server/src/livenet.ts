import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import type { DatabaseSync } from "node:sqlite";
import { DISCOVER_PORT, discoverRequest, hdhrStreamUrl, parseDiscover, parseDiscoverReply, parseHdhrGuide, parseLineup, type HdhrDevice } from "./logic/hdhr.js";
import { gunzipSync } from "node:zlib";
import { lookup } from "node:dns/promises";
import { markRefreshed, replaceChannels, replaceEpg, setMaxConn, sourceSecret, type SourceSecret } from "./live.js";
import { parseM3u } from "./logic/m3u.js";
import { isPrivateHost, streamAllowed } from "./logic/ssrf.js";
import { XmltvParser, type Programme } from "./logic/xmltv.js";
import { parseAccount, parseXtreamChannels, xtreamApiUrl, xtreamEpgUrl, xtreamStreamUrl } from "./logic/xtream.js";

/** GET JSON from a provider the admin configured. Short timeout, size cap, no redirects (a redirect could leave the configured host). */
export async function getJson(url: string, timeoutMs = 8000, maxBytes = 20_000_000): Promise<unknown> {
  const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`provider answered ${r.status}`);
  const text = await r.text();
  if (text.length > maxBytes) throw new Error("provider response too large");
  return JSON.parse(text);
}

/** Ask the device at `baseUrl` who it is. */
export async function hdhrInfo(baseUrl: string): Promise<HdhrDevice> {
  const d = parseDiscover(await getJson(`${baseUrl}/discover.json`), baseUrl);
  if (typeof d === "string") throw new Error(d);
  return d;
}

/** Broadcast on the LAN and collect replying devices for `ms`. Untested against real hardware. */
export function discoverHdhr(ms = 1500): Promise<string[]> {
  return new Promise((resolve) => {
    const found = new Set<string>();
    const sock = createSocket("udp4");
    const done = () => { try { sock.close(); } catch { /* already closed */ } resolve([...found]); };
    sock.on("error", done);
    sock.on("message", (m) => { const u = parseDiscoverReply(m); if (u) found.add(u); });
    sock.bind(0, () => { sock.setBroadcast(true); sock.send(discoverRequest(), DISCOVER_PORT, "255.255.255.255"); setTimeout(done, ms).unref(); });
  });
}

/** Read the device lineup and store it as the source's channels. Returns the stored count. */
export async function importHdhr(db: DatabaseSync, sourceId: number, baseUrl: string): Promise<number> {
  const list = parseLineup(await getJson(`${baseUrl}/lineup.json`));
  if (!list.length) throw new Error("the device reports no channels (scan for channels in its setup page)");
  return replaceChannels(db, sourceId, list.map((c) => ({ ref: c.ref, number: c.number, name: c.name + (c.hd ? " HD" : ""), epgId: c.ref })));
}

/**
 * The guide HDHomeRun devices use: SiliconDust's cloud service, keyed by the device's own DeviceAuth. Needs internet on the server.
 * It returns a few hours per call, so follow on from the last end time until 48 h are covered. Untested against the real service.
 */
export async function importHdhrGuide(db: DatabaseSync, sourceId: number, baseUrl: string): Promise<number> {
  const dev = await hdhrInfo(baseUrl);
  if (!dev.deviceAuth) throw new Error("the device did not give a guide key");
  const api = process.env.HDHR_GUIDE_URL ?? "https://api.hdhomerun.com/api/guide.php";
  const now = Date.now(), end = now + 48 * 3_600_000, all: ReturnType<typeof parseHdhrGuide> = [];
  try {
    let from = 0;
    for (let i = 0; i < 24; i++) {
      const page = parseHdhrGuide(await getJson(`${api}?DeviceAuth=${encodeURIComponent(dev.deviceAuth)}${from ? `&Start=${Math.floor(from / 1000)}` : ""}`, 20000, 40_000_000));
      all.push(...page);
      // Continue from where the *shortest* channel's data ends: one channel with a long programme must not skip the gap other channels still have.
      const ends = new Map<string, number>();
      for (const p of page) ends.set(p.channel, Math.max(ends.get(p.channel) ?? 0, p.stop));
      const last = ends.size ? Math.min(...ends.values()) : 0, far = ends.size ? Math.max(...ends.values()) : 0;
      if (!far || far <= from || last >= end) break; // nothing new, or far enough ahead
      from = last > from ? last : far; // a channel that never advances cannot stall the paging
    }
  } catch (e) { throw new Error(scrub((e as Error).message, [dev.deviceAuth])); }
  if (!all.length) throw new Error("the guide service returned nothing for this device");
  const seen = new Set<string>(); // pages overlap now, so keep each programme once
  return replaceEpg(db, sourceId, all.filter((p) => { const k = p.channel + "|" + p.start; return !seen.has(k) && !!seen.add(k); }), now);
}

/** Log in, read categories + live streams, store channels and the provider's connection limit. Provider errors never include the credentials. */
export async function importXtream(db: DatabaseSync, src: SourceSecret): Promise<number> {
  const u = src.username ?? "", p = src.password ?? "";
  try {
    const acct = parseAccount(await getJson(xtreamApiUrl(src.url, u, p)));
    if (typeof acct === "string") throw new Error(acct);
    setMaxConn(db, src.id, acct.maxConnections);
    const [cats, streams] = await Promise.all([getJson(xtreamApiUrl(src.url, u, p, "get_live_categories"), 15000), getJson(xtreamApiUrl(src.url, u, p, "get_live_streams"), 30000, 80_000_000)]);
    const list = parseXtreamChannels(streams, cats);
    if (!list.length) throw new Error("the account has no live channels");
    return replaceChannels(db, src.id, list);
  } catch (e) { throw new Error(scrub((e as Error).message, [u, p])); }
}

const scrub = (msg: string, secrets: string[]) => secrets.filter(Boolean).reduce((m, s) => m.split(s).join("***").split(encodeURIComponent(s)).join("***"), msg);

/** Download an XMLTV guide (plain or gzip) and store the part that matters. ponytail: whole body in memory (150 MB cap), parsed in slices. */
export async function importEpg(db: DatabaseSync, sourceId: number, url: string, secrets: string[] = []): Promise<number> {
  try {
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`guide answered ${r.status}`);
    let buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 150_000_000) throw new Error("guide is too large");
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf, { maxOutputLength: 600_000_000 });
    const text = buf.toString("utf8"), parser = new XmltvParser(), all: Programme[] = [];
    const now = Date.now(), from = now - 3 * 3_600_000, to = now + 48 * 3_600_000;
    for (let i = 0; i < text.length; i += 1_000_000) for (const p of parser.push(text.slice(i, i + 1_000_000))) if (p.stop > from && p.start < to) all.push(p);
    return replaceEpg(db, sourceId, all, now);
  } catch (e) { throw new Error(scrub((e as Error).message, secrets)); }
}

/** Import a plain M3U (URL or the pasted text) and its guide (x-tvg-url or the configured guide URL). */
export async function importM3u(db: DatabaseSync, src: SourceSecret): Promise<{ channels: number; epgUrl?: string }> {
  let text = src.content;
  if (text == null) {
    const r = await fetch(src.url, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`list answered ${r.status}`);
    text = await r.text();
    if (text.length > 60_000_000) throw new Error("list is too large");
  }
  const parsed = parseM3u(text);
  if (!parsed.channels.length) throw new Error("no http(s) channels found in the list");
  return { channels: replaceChannels(db, src.id, parsed.channels), epgUrl: parsed.epgUrl };
}

/** Re-read a source's channels and guide. Guide errors do not fail the refresh. */
export async function refreshSource(db: DatabaseSync, id: number): Promise<{ channels: number; guide?: number; guideError?: string }> {
  const src = sourceSecret(db, id);
  if (!src) throw new Error("no such source");
  let channels: number, guideUrl: string | null = src.epgUrl;
  if (src.type === "hdhomerun") {
    channels = await importHdhr(db, src.id, src.url);
    try { setMaxConn(db, src.id, (await hdhrInfo(src.url)).tuners); } catch { /* keep the default cap */ }
    if (!guideUrl) {
      markRefreshed(db, id);
      try { return { channels, guide: await importHdhrGuide(db, id, src.url) }; } catch (e) { return { channels, guideError: (e as Error).message }; }
    }
  } else if (src.type === "xtream") {
    channels = await importXtream(db, src);
    guideUrl = guideUrl ?? xtreamEpgUrl(src.url, src.username ?? "", src.password ?? "");
  } else {
    const r = await importM3u(db, src);
    channels = r.channels;
    const listed = r.epgUrl && streamAllowed(src.url, r.epgUrl) && (new URL(r.epgUrl).hostname === new URL(src.url).hostname || await resolvesPublic(new URL(r.epgUrl).hostname)); // untrusted: same rules as streams
    guideUrl = guideUrl ?? (listed ? r.epgUrl! : null);
  }
  markRefreshed(db, id);
  if (!guideUrl) return { channels };
  try { return { channels, guide: await importEpg(db, id, guideUrl, [src.username ?? "", src.password ?? ""]) }; }
  catch (e) { return { channels, guideError: (e as Error).message }; }
}

/** DNS check for a stream host that is not the configured source host: every address must be public. */
async function resolvesPublic(host: string): Promise<boolean> {
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return !isPrivateHost(host);
  try { return (await lookup(host, { all: true })).every((a) => !isPrivateHost(a.address)); } catch { return false; }
}

/** The URL ffmpeg should open for a channel, or an error text. Built here from stored data; never sent to clients. */
export async function resolveStream(db: DatabaseSync, channelId: number): Promise<{ url: string; sourceId: number; maxConn: number | null; plain: boolean } | string | undefined> {
  const r = db.prepare("SELECT c.ref, c.stream_url su, s.id sid FROM live_channels c JOIN live_sources s ON s.id = c.source_id WHERE c.id = ? AND s.enabled = 1").get(channelId) as { ref: string; su: string | null; sid: number } | undefined;
  if (!r) return undefined;
  const src = sourceSecret(db, r.sid)!;
  let url: string | undefined;
  if (src.type === "hdhomerun") url = hdhrStreamUrl(src.url, r.ref);
  else if (src.type === "xtream") url = xtreamStreamUrl(src.url, src.username ?? "", src.password ?? "", r.ref);
  else if (r.su) {
    const host = new URL(r.su).hostname;
    if (!streamAllowed(src.url, r.su) || (host !== new URL(src.url).hostname && !(await resolvesPublic(host)))) return "stream address is not allowed";
    url = r.su;
  }
  return url ? { url, sourceId: src.id, maxConn: src.maxConn, plain: url === r.su } : "this channel has no stream"; // plain = the playlist's own address, not one built from source credentials
}

/** Probe every visible radio station (group "Radio...") and hide the ones that do not answer; returns the names hidden. Admin can unhide them per channel. */
export async function hideDeadRadio(db: DatabaseSync, ffmpeg = "ffmpeg"): Promise<{ checked: number; hidden: string[] }> {
  const rows = db.prepare("SELECT c.id, c.name FROM live_channels c JOIN live_sources s ON s.id = c.source_id WHERE s.enabled = 1 AND c.hidden = 0 AND c.grp LIKE 'Radio%'").all() as { id: number; name: string }[];
  const hidden: string[] = [];
  const alive = async (id: number) => {
    const r = await resolveStream(db, id);
    if (!r || typeof r === "string") return false;
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 8000);
    try { const res = await fetch(r.url, { headers: { "User-Agent": "nerdflix" }, signal: ac.signal }); if (!res.ok) return false; } catch { return false; } finally { clearTimeout(t); ac.abort(); }
    // Answering is not enough: some stations connect fine but ffmpeg (which the player uses) cannot decode them. Decode 2 s for real.
    return await new Promise<boolean>((done) => execFile(ffmpeg, ["-v", "error", "-t", "2", "-i", r.url, "-vn", "-f", "null", "-"], { timeout: 15_000 }, (err) => done(!err)));
  };
  let i = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { // ponytail: 6 probes at a time keeps a provider from seeing a burst
    for (let r = rows[i++]; r; r = rows[i++]) if (!(await alive(r.id))) { db.prepare("UPDATE live_channels SET hidden = 1 WHERE id = ?").run(r.id); hidden.push(r.name); }
  }));
  return { checked: rows.length, hidden };
}

export { hdhrStreamUrl, xtreamEpgUrl };
