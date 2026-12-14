import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { setupPangolin } from "./pangolinctl.js";
import { demuxer } from "./logic/demuxer.js";
import fastifyStatic from "@fastify/static";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { promises as fsp, accessSync, constants, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { sidecarStem } from "./logic/rename.js";
import type { DatabaseSync } from "node:sqlite";
import { createAuth, type Principal } from "./auth.js";
import { space } from "./dbbackup.js";
import { HlsManager } from "./hls.js";
import { setupDomain, validHostname } from "./cloudflare.js";
import type { Tailscale } from "./tailscale.js";
import type { Tunnel } from "./tunnel.js";
import { matchManually, measureLoudness, probeFiles, probeOne, refreshMetadata, tmdbFetcher, type TmdbFetcher } from "./jobs.js";
import { getSetting, libraryIssues, nextFor, search, setSetting } from "./library.js";
import {
  albumTracks, personTitles, sideVideos, continueWatching, details, historyItems, home, itemsByIds, listAlbums, listMovies, listShows, movieFacets,
  playbackRow, saveProgress, setWatched, setWatchlist, showDetail, watchlistItems, type MovieQuery,
  restrictionsOf, visibleMediaPath,
} from "./media.js";
import { DEFAULT_PREFS, parsePrefsUpdate, pickAudio, pickSubtitle, type LangPrefs } from "./logic/langpolicy.js";
import { pickLanAddress } from "./logic/net.js";
import { CAST_CAPS, CAST_MAX_HEIGHT, decidePlayback, type Caps } from "./logic/playback.js";
import { coverFor } from "./art.js";
import { parseLrc } from "./logic/lrc.js";
import { getEdit, mergeInto, parseEdit, setEdit, split } from "./edits.js";
import { createInvite, initInvites, listInvites, redeemInvite, revokeInvite } from "./invites.js";
import { continueExtras, dismissExtra } from "./continue.js";
import { Recorder, addRecording, addSeriesRecording, deleteRule, initRecordings, listRecordings, listRules, parseRuleOpts } from "./recordings.js";
import { FileBuilder } from "./trickplay.js";
import { scanAsync } from "./scan.js";
import { detectMarkers } from "./detect.js";
import { buildSpec, type RouteInfo } from "./openapi.js";
import { addWebhook, deleteWebhook, emit, initWebhooks, listWebhooks, watchStops } from "./webhooks.js";
import { readDisc, ripDisc, ripStatus } from "./rip.js";
import { downloadArgs } from "./logic/download.js";
import { planTrickplay, trickplayArgs, type TrickPlan } from "./logic/trickplay.js";
import { addToCollection, createCollection, deleteCollection, getCollection, initCollections, listCollections, removeFromCollection, renameCollection } from "./collections.js";
import { addToPlaylist, createPlaylist, deletePlaylist, getPlaylist, initPlaylists, listPlaylists, removeFromPlaylist, renamePlaylist, reorderPlaylist } from "./playlists.js";
import { searchYoutube } from "./youtube.js";
import { guardedGet, initPodcasts, refreshPodcast } from "./podcasts.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getGame, initGames, listGames, loadState, saveState, SYSTEMS, MAX_STATE } from "./games.js";
import { getComic, initComics, listComics, saveComicProgress, comicPages } from "./comics.js";
import { initPhotos, listPhotoAlbums, listPhotos, photoPath } from "./photos.js";
import { getBook, initBooks, listBooks, saveBookProgress } from "./books.js";
import { applyRename, renamePreview } from "./rename.js";
import { Mounts, addRemote, deleteRemote, initRemotes, listRemotes, parseRemote, seal, unseal, REMOTE_TYPES } from "./remotes.js";
import { addCategory, addLibrary, browse, insideRootAsync, deleteCategory, deleteLibrary, initLibraries, listCategories, listLibraries, renameLibrary, setLibraryCategory, setLibraryOwner } from "./libraries.js";
import { epubInfo, openZip } from "./logic/epub.js";
import { listenBrainzBody, shouldScrobble, validToken } from "./logic/scrobble.js";
import { exportState, importState } from "./backup.js";
import { parseFfprobeChapters } from "./logic/markers.js";
import { findDuplicates } from "./logic/duplicates.js";
import { cleanProgress } from "./logic/progress.js";
import { parseProfile } from "./logic/profile.js";
import { NowPlaying, capHeight, parseLimits, withinHours, type Limits } from "./logic/limits.js";
import { discoverHdhr, hdhrInfo, hideDeadRadio, refreshSource, resolveStream } from "./livenet.js";
import { icyTitle } from "./icy.js";
import { addSource, liveGuide, updateChannel, deleteSource, liveChannels, liveSources, parseSourceInput, updateSource } from "./live.js";
import { channelById, channels, EPOCH, generateChannels, guideFor, nowOn, parseSource } from "./tv.js";
import type { DirectCtl } from "./directctl.js";
import { createLimiter } from "./logic/ratelimit.js";
import { AgentHub, agentByToken, agentName, createAgent, deleteAgent, initAgents, newRelayKey, sameKey } from "./agents.js";
import { finished } from "node:stream/promises";
import { checkPin, hashPin, validPin } from "./logic/pin.js";
import { checkUpdate } from "./update.js";
import { uploadName } from "./logic/uploadName.js";
import type { ProbeInfo, Track } from "./logic/probe.js";

declare module "fastify" {
  interface FastifyRequest { principal?: Principal }
}

const run = promisify(execFile);
const KIDS_WRITE = new Set(["/api/pin/verify", "/api/media/:id/progress", "/api/media/:id/watched", "/api/watchlist/:id", "/api/media/:id/playback", "/api/hls/:sid", "/api/history/:id", "/api/continue/:type/:id", "/api/tv/favs", "/api/profile/pin/verify", "/api/podcasts/episodes/:id/progress"]);
const KIDS_NO_READ = new Set(["/api/tmdb/search", "/api/library/duplicates", "/api/library/issues", "/api/devices", "/api/scrobble", "/api/backup", "/api/youtube/search"]);

export interface AppOpts {
  db: DatabaseSync;
  mediaRoot: string;
  webDir: string;
  dataDir: string;
  /** One of: the admin token, or its SHA-256 hex (index.ts stores only the hash). */
  adminToken?: string;
  adminTokenHash?: string;
  /** Trust X-Forwarded-For (only behind your own reverse proxy / tunnel); otherwise rate limits key on the socket address. */
  trustProxy?: boolean | string;
  hls: HlsManager;
  ffmpeg?: string;
  /** CD ripping: the drive and a writable folder for the FLAC files (unset = ripping off). */
  rip?: { device: string; dir: string };
  tmdb?: TmdbFetcher;
  imageFetch?: (url: string) => Promise<Buffer | undefined>;
  podcastAudioFetch?: typeof guardedGet;
  /** Submit a listen to ListenBrainz (injected in tests). */
  listenBrainz?: (token: string, body: unknown) => Promise<void>;
  /** Base URL a TV on the LAN can reach (cast). Defaults to http://<lan ip>:<port>. */
  lanBase?: string;
  port?: number;
  logger?: boolean;
  /** Remote shares (SMB, SFTP, FTP, WebDAV, S3) mounted as folders with rclone; absent where rclone/FUSE is unavailable. */
  mounts?: Mounts;
  /** Public tunnel (cloudflared) an admin can start from Settings; absent in tests. */
  tunnel?: Pick<Tunnel, "start" | "stop" | "status">;
  /** Tailscale node an admin can join from Settings; absent in tests. */
  tailscale?: Pick<Tailscale, "connect" | "disconnect" | "status">;
  /** fetch used for the Cloudflare API (injected in tests). */
  cfFetch?: typeof fetch;
  /** Public HTTPS listener (docs/direct-access.md): its name and public port (443 is left out of the address), advertised to clients at /api/endpoints. */
  directCtl?: DirectCtl;
}

const bearer = (h?: string) => (h?.startsWith("Bearer ") ? h.slice(7) : undefined);
// Matched route patterns (not raw URLs) that skip auth. Self-protecting: signed URL (stream, subtitles),
// unguessable session id (hls), or harmless public assets (img). Anything else under /api is denied by default.
const PUBLIC_ROUTES = new Set(["/api/health", "/api/app/phone.apk", "/api/app/phone", "/api/app/desktop.exe", "/api/app/desktop", "/api/openapi.json", "/api/pair/start", "/api/pair/poll", "/api/invites/redeem", "/api/agent/poll", "/api/agent/jobs/:id", "/api/img/:size/:file", "/api/stream/:id", "/api/podcasts/episodes/:id/audio",
  "/api/hls/:sid/:name", "/api/subtitles/:id/:file", "/api/art/:id", "/api/trickplay/:id", "/api/download/:id", "/api/bookfile/:id/:exp/:sig/*", "/api/photofile/:id/:exp/:sig/:size", "/api/comicfile/:id/:exp/:sig/:page", "/api/gamefile/:id/:exp/:sig"]);

const DEFAULT_CAPS: Caps = { containers: ["mp4", "webm"], video: ["h264"], audio: ["aac", "mp3", "opus"] };
const KNOWN = { containers: ["mp4", "webm", "mkv", "mp3", "flac", "ogg", "aac", "wav"], video: ["h264", "hevc", "vp8", "vp9", "av1"], audio: ["aac", "mp3", "opus", "flac", "vorbis", "ac3", "eac3", "pcm_s16le"] };
const pick = (v: unknown, allowed: string[]) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && allowed.includes(x)) : []);
export const cleanCaps = (c: unknown): Caps => {
  const o = (c ?? {}) as Record<string, unknown>;
  return c ? { containers: pick(o.containers, KNOWN.containers), video: pick(o.video, KNOWN.video), audio: pick(o.audio, KNOWN.audio) } : DEFAULT_CAPS;
};

const langNames = new Intl.DisplayNames(["en"], { type: "language" });
const langName = (code?: string) => { if (!code) return undefined; try { return langNames.of(code) ?? code; } catch { return code; } };
const trackLabel = (t: Track) => [langName(t.lang) ?? "Unknown", t.title && !/^(english|français|francais|spanish)$/i.test(t.title) ? `· ${t.title}` : "", t.sdh && !/sdh/i.test(t.title ?? "") ? "(SDH)" : "", t.forced ? "(forced)" : ""].filter(Boolean).join(" ");

const IMG_TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };
const num = (v: unknown): number | undefined => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) ? n : undefined; };

// Library files can sit on a network mount (rclone, an agent's PC). A blocking existsSync/statSync on a stalled mount freezes the whole server, so these run on the thread pool and give up after 5 s.
const within = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error("storage timed out")), 5000).unref())]);
const present = (p: string) => within(fsp.access(p)).then(() => true, () => false);
const stat = (p: string) => within(fsp.stat(p));

export async function buildApp(o: AppOpts) {
  const { db, hls } = o;
  // /api/v1/... is the stable alias of /api/...; it is rewritten before routing, so auth and limits see one route table.
  const app = Fastify({ logger: o.logger ?? false, trustProxy: o.trustProxy ?? false, rewriteUrl: (req) => (req.url ?? "").replace(/^\/api\/v1(?=[/?]|$)/, "/api") });
  const routeList: RouteInfo[] = [];
  app.addHook("onRoute", (r) => { for (const m of [r.method].flat()) routeList.push({ method: m, url: r.url }); });
  const auth = createAuth(db, o.adminTokenHash ? { hash: o.adminTokenHash } : (o.adminToken ?? ""));
  const lanBase = () => o.lanBase ?? `http://${pickLanAddress(networkInterfaces() as never) ?? "127.0.0.1"}:${o.port ?? 8080}`;
  const ffmpeg = o.ffmpeg ?? "ffmpeg";
  mkdirSync(join(o.dataDir, "img"), { recursive: true });
  mkdirSync(join(o.dataDir, "subs"), { recursive: true });
  mkdirSync(join(o.dataDir, "art"), { recursive: true });
  app.addHook("onClose", async () => hls.stopAll());

  await app.register(fastifyStatic, { root: o.webDir, index: "index.html", cacheControl: false, setHeaders: (res) => { res.header("cache-control", "no-cache"); } }); // revalidate (etag) so a new release shows up at once, not after the CDN/browser TTL

  // Baseline hardening for every response: no sniffing, no framing by other sites, no referrer leaks; HSTS once a proxy says the request was https.
  app.addHook("onSend", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff").header("x-frame-options", "SAMEORIGIN").header("referrer-policy", "no-referrer");
    if (req.headers["x-forwarded-proto"] === "https") reply.header("strict-transport-security", "max-age=15552000");
  });

  // Per-IP limits on the unauthenticated surface: bad tokens, starting/polling pairings, PIN guesses.
  const badAuth = createLimiter(30, 60_000), pairStart = createLimiter(10, 60_000), pairPoll = createLimiter(90, 60_000), pinTries = createLimiter(5, 60_000), inviteTries = createLimiter(10, 60_000);
  const tooMany = (reply: { code: (n: number) => { send: (x: unknown) => unknown } }) => reply.code(429).send({ error: "too many requests, slow down" });

  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions?.url;
    // The root admin token never works over the internet-facing listener (it marks its sockets); admin devices still do.
    if ((req.raw.socket as { direct?: boolean }).direct && (auth.authenticate(bearer(req.headers.authorization)) as { root?: boolean } | undefined)?.root) return reply.code(403).send({ error: "the admin token is not accepted on the direct listener; use an admin device" });
    if (route === "/api/pair/start" && !pairStart.hit(req.ip)) return tooMany(reply);
    if (route === "/api/pair/poll" && !pairPoll.hit(req.ip)) return tooMany(reply);
    if (route === "/api/invites/redeem" && !inviteTries.hit(req.ip)) return tooMany(reply);
    if (route && PUBLIC_ROUTES.has(route)) return;
    if (!/^\/api(\/|$)/i.test(req.url.split("?")[0]) && !route?.startsWith("/api/")) return; // static web files
    if (badAuth.blocked(req.ip)) return tooMany(reply);
    const p = auth.authenticate(bearer(req.headers.authorization));
    if (!p) { badAuth.hit(req.ip); return reply.code(401).send({ error: "unauthorized" }); }
    // The admin may browse as any profile (X-Profile), e.g. to preview what a kids profile sees; its restrictions then apply.
    const as = Number(req.headers["x-profile"]);
    if (p.kind === "admin" && as > 1 && db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(as)) p.profile = as;
    req.principal = p;
    // Kids profiles are read-only: no writes except their own progress/watchlist, and none of the admin-style reads.
    if (restrictionsOf(db, p.profile).kids) {
      const writeOk = KIDS_WRITE.has(route ?? "") || (req.method === "DELETE" && route === "/api/watchlist/:id");
      if ((req.method !== "GET" && !writeOk) || KIDS_NO_READ.has(route ?? "") || route?.startsWith("/api/live") || route?.startsWith("/api/books") || route?.startsWith("/api/photo") || route?.startsWith("/api/comic") || route?.startsWith("/api/game")) return reply.code(403).send({ error: "not allowed for this profile" });
    }
  });

  app.get("/api/direct", async (req, reply) => adminOnly(req, reply) ? (o.directCtl?.status() ?? { enabled: false, unavailable: true }) : reply);
  app.post<{ Body: { hostname?: unknown; apiToken?: unknown } }>("/api/direct", async (req, reply) => {
    if (!adminOnly(req, reply) || !o.directCtl) return reply;
    try { await o.directCtl.set(String(req.body?.hostname ?? "").trim().toLowerCase(), String(req.body?.apiToken ?? "").trim()); } catch (e) { return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) }); }
    return o.directCtl.status();
  });
  app.delete("/api/direct", async (req, reply) => {
    if (!adminOnly(req, reply) || !o.directCtl) return reply;
    try { o.directCtl.clear(); } catch (e) { return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) }); }
    return o.directCtl.status();
  });
  // Pangolin tunnel: the tunnel itself runs as a separate container; this only remembers its public address so Settings can show which remote access is in use.
  app.get("/api/pangolin", async (req, reply) => adminOnly(req, reply) ? { url: getSetting(db, "pangolin_url") ?? "" } : reply);
  app.put<{ Body: { url?: unknown } }>("/api/pangolin", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const raw = String(req.body?.url ?? "").trim();
    if (!raw) { setSetting(db, "pangolin_url", ""); return { url: "" }; }
    let u: URL;
    try { u = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw); } catch { return reply.code(400).send({ error: "Enter the address Pangolin shows for the resource, such as https://name.tunneled.to" }); }
    if (u.protocol !== "https:" || !u.hostname.includes(".")) return reply.code(400).send({ error: "Enter the https address Pangolin shows for the resource" });
    setSetting(db, "pangolin_url", u.origin);
    return { url: u.origin };
  });
  // One-click setup: org API key + org ID + a name. The key is used for this request only.
  app.post<{ Body: { apiKey?: unknown; orgId?: unknown; name?: unknown; hostname?: unknown; cfToken?: unknown } }>("/api/pangolin/setup", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const apiKey = String(req.body?.apiKey ?? "").trim(), orgId = String(req.body?.orgId ?? "").trim(), name = String(req.body?.name ?? "").trim().toLowerCase();
    if (!apiKey || !orgId) return reply.code(400).send({ error: "Paste the Pangolin API key and the organization ID" });
    const hostname = String(req.body?.hostname ?? "").trim().toLowerCase(), cfToken = String(req.body?.cfToken ?? "").trim() || (getSetting(db, "direct_cf_token") ?? ""); // blank = reuse the token saved for direct access
    if (hostname) { // your own domain: Pangolin CNAME records are added in Cloudflare
      if (!validHostname(hostname) || hostname.split(".").length < 3) return reply.code(400).send({ error: "Custom domain: a subdomain such as media.example.com" });
      if (!cfToken) return reply.code(400).send({ error: "Custom domain needs a Cloudflare API token (Zone: DNS: Edit) to add the records" });
      if (o.directCtl?.config()?.hostname === hostname) return reply.code(400).send({ error: "That name is used by direct access. Turn direct access off or pick another name." });
    } else if (!/^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/.test(name)) return reply.code(400).send({ error: "Name: letters, digits and dashes, such as nerdflix" });
    try {
      const r = await setupPangolin(o.cfFetch ?? fetch, { apiKey, orgId, name: name || hostname.split(".")[0], dataDir: o.dataDir, target: "server", port: 8080, custom: hostname ? { hostname, cfToken } : undefined });
      setSetting(db, "pangolin_url", r.url);
      return { url: r.url, notes: r.notes };
    } catch (e) { return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) }); }
  });
  app.get("/api/endpoints", async () => { const d = o.directCtl?.config(); return { lan: lanBase(), direct: d ? `https://${d.hostname}${d.port === 443 ? "" : ":" + d.port}` : null }; });
  initBooks(db);
  initPhotos(db);
  initComics(db);
  initGames(db);
  initWebhooks(db);
  initPodcasts(db);
  initPlaylists(db);
  initCollections(db);
  initLibraries(db);
  initRemotes(db);
  const sendAssetFile = async (method: string, reply: FastifyReply, path: string, type: string, cache?: string) => {
    const file = await fsp.open(path, "r").catch(() => undefined);
    if (!file) return reply.code(404).send();
    const metadata = await file.stat().catch(() => undefined);
    if (!metadata?.isFile() || method === "HEAD") await file.close();
    if (!metadata?.isFile()) return reply.code(404).send();
    if (cache) reply.header("cache-control", cache);
    return reply.header("content-length", metadata.size).type(type)
      .send(method === "HEAD" ? undefined : file.createReadStream());
  };
  type SignedAssetRequest = FastifyRequest<{ Params: { id: string }; Querystring: { exp?: string; sig?: string } }>;
  const serveDerivedFile = (offset: number, pathFor: (id: number) => string, type: string, cache?: string) =>
    async (req: SignedAssetRequest, reply: FastifyReply) => {
      const id = Number(req.params.id), { exp, sig } = req.query;
      if (!(sig && auth.verifyStream(offset + id, Number(exp), sig))) return reply.code(401).send({ error: "unauthorized" });
      return sendAssetFile(req.method, reply, pathFor(id), type, cache);
    };
  // --- trickplay: seek-bar preview sheet, built on first request. Status is polled; the image itself loads through a signed URL (an <img>/CSS background cannot send the token) ---
  const trickplay = new FileBuilder<TrickPlan>(join(o.dataDir, "trickplay"), "jpg", trickplayArgs);
  const TP_SIGN = 3_000_000_000;
  app.get<{ Params: { id: string }; Querystring: { peek?: string } }>("/api/media/:id/trickplay", async (req, reply) => {
    const id = Number(req.params.id), row = playbackRow(db, id, req.principal!.profile);
    if (!row) return reply.code(404).send();
    const plan = row.kind === "video" ? planTrickplay(row.duration ?? 0, row.width ?? 0, row.height ?? 0) : undefined;
    if (!plan) return { status: "none" };
    if (req.query.peek && !trickplay.ready(id)) return { status: "none" }; // poster hover previews only use sheets that already exist; they never start an ffmpeg build
    const st = req.method === "HEAD" ? trickplay.status(id) : trickplay.request(id, row.path, plan);
    if (st !== "ready") return { status: st === "failed" ? "none" : "pending" };
    const { exp, sig } = auth.signStream(TP_SIGN + id, 6 * 3600);
    return { status: "ready", url: `/api/trickplay/${id}?exp=${exp}&sig=${sig}`, ...plan };
  });
  const serveTrickplay = serveDerivedFile(TP_SIGN, trickplay.file, "image/jpeg", "private, max-age=86400");
  app.head("/api/trickplay/:id", serveTrickplay);
  app.get("/api/trickplay/:id", serveTrickplay);

  // --- offline downloads: the client stores the file itself. Audio is the original file; video is a small 720p copy made on first ask (poll until ready).
  const downloads = new FileBuilder<null>(join(o.dataDir, "downloads"), "mp4", downloadArgs, 6 * 3600_000);
  const DL_SIGN = 4_000_000_000;
  app.post<{ Params: { id: string } }>("/api/media/:id/download", async (req, reply) => {
    const id = Number(req.params.id), row = playbackRow(db, id, req.principal!.profile);
    if (!row || !(await present(row.path))) return reply.code(404).send();
    if (row.kind === "audio") {
      const { exp, sig } = auth.signStream(id, 6 * 3600);
      return { status: "ready", url: `/api/stream/${id}?exp=${exp}&sig=${sig}`, size: (await stat(row.path)).size, type: extname(row.path).slice(1).toLowerCase() };
    }
    const st = downloads.request(id, row.path, null);
    if (st === "failed") return reply.code(502).send({ error: "The server could not convert this file" });
    if (st === "pending") return { status: "pending" };
    const { exp, sig } = auth.signStream(DL_SIGN + id, 6 * 3600);
    return { status: "ready", url: `/api/download/${id}?exp=${exp}&sig=${sig}`, size: statSync(downloads.file(id)).size, type: "mp4" };
  });
  const serveDownload = serveDerivedFile(DL_SIGN, downloads.file, "video/mp4");
  app.head("/api/download/:id", serveDownload);
  app.get("/api/download/:id", serveDownload);

  // --- collections: shared, hand-picked groups; everyone reads (filtered by profile), only the admin edits ---
  app.get("/api/collections", async (req) => listCollections(db, req.principal!.profile));
  app.get<{ Params: { id: string } }>("/api/collections/:id", async (req, reply) => getCollection(db, req.principal!.profile, Number(req.params.id)) ?? reply.code(404).send());
  app.post<{ Body: { name?: string } }>("/api/collections", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const r = createCollection(db, req.body?.name, Date.now());
    return typeof r === "string" ? reply.code(400).send({ error: r }) : { id: r };
  });
  app.put<{ Params: { id: string }; Body: { name?: string } }>("/api/collections/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const r = renameCollection(db, Number(req.params.id), req.body?.name);
    return typeof r === "string" ? reply.code(400).send({ error: r }) : r ? { ok: true } : reply.code(404).send();
  });
  app.delete<{ Params: { id: string } }>("/api/collections/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return deleteCollection(db, Number(req.params.id)) ? { ok: true } : reply.code(404).send();
  });
  app.post<{ Params: { id: string }; Body: { ids?: number[] } }>("/api/collections/:id/items", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!Array.isArray(req.body?.ids) || req.body.ids.length > 1000) return reply.code(400).send({ error: "expected {ids: [mediaId, ...]}" });
    const n = addToCollection(db, Number(req.params.id), req.body.ids);
    return n === undefined ? reply.code(404).send() : { added: n };
  });
  app.delete<{ Params: { id: string; mid: string } }>("/api/collections/:id/items/:mid", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return removeFromCollection(db, Number(req.params.id), Number(req.params.mid)) ? { ok: true } : reply.code(404).send();
  });

  // --- playlists (per profile; kids profiles can read but not edit, like the rest of the library) ---
  app.get("/api/playlists", async (req) => listPlaylists(db, req.principal!.profile));
  app.post<{ Body: { name?: string } }>("/api/playlists", async (req, reply) => {
    const r = createPlaylist(db, req.principal!.profile, req.body?.name, Date.now());
    return typeof r === "string" ? reply.code(400).send({ error: r }) : { id: r };
  });
  app.get<{ Params: { id: string } }>("/api/playlists/:id", async (req, reply) => getPlaylist(db, req.principal!.profile, Number(req.params.id)) ?? reply.code(404).send());
  app.put<{ Params: { id: string }; Body: { name?: string } }>("/api/playlists/:id", async (req, reply) => {
    const r = renamePlaylist(db, req.principal!.profile, Number(req.params.id), req.body?.name);
    return typeof r === "string" ? reply.code(400).send({ error: r }) : r ? { ok: true } : reply.code(404).send();
  });
  app.delete<{ Params: { id: string } }>("/api/playlists/:id", async (req, reply) => deletePlaylist(db, req.principal!.profile, Number(req.params.id)) ? { ok: true } : reply.code(404).send());
  app.post<{ Params: { id: string }; Body: { ids?: number[] } }>("/api/playlists/:id/items", async (req, reply) => {
    if (!Array.isArray(req.body?.ids) || req.body.ids.length > 1000) return reply.code(400).send({ error: "expected {ids: [mediaId, ...]}" });
    const n = addToPlaylist(db, req.principal!.profile, Number(req.params.id), req.body.ids);
    return n === undefined ? reply.code(404).send() : { added: n };
  });
  app.delete<{ Params: { id: string; mid: string } }>("/api/playlists/:id/items/:mid", async (req, reply) =>
    removeFromPlaylist(db, req.principal!.profile, Number(req.params.id), Number(req.params.mid)) ? { ok: true } : reply.code(404).send());
  app.put<{ Params: { id: string }; Body: { ids?: number[] } }>("/api/playlists/:id/order", async (req, reply) => {
    if (!Array.isArray(req.body?.ids)) return reply.code(400).send({ error: "expected {ids: [mediaId, ...]}" });
    return reorderPlaylist(db, req.principal!.profile, Number(req.params.id), req.body.ids) ? { ok: true } : reply.code(404).send();
  });

  // --- YouTube: account-free search; the web client plays results in YouTube's embed ---
  app.get<{ Querystring: { q?: string } }>("/api/youtube/search", async (req, reply) => {
    const q = (req.query.q ?? "").trim().slice(0, 200);
    if (q.length < 2) return [];
    try { return await searchYoutube(q); } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });

  // --- podcasts: RSS feeds; audio is streamed through the server (range-forwarded) so the page never contacts third-party hosts ---
  app.get("/api/podcasts", async () => db.prepare("SELECT id, title, image FROM podcasts ORDER BY title COLLATE NOCASE").all());
  app.post<{ Body: { url?: string } }>("/api/podcasts", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const url = req.body?.url?.trim() ?? "";
    if (!/^https?:\/\//i.test(url) || url.length > 1000) return reply.code(400).send({ error: "expected an http(s) feed URL" });
    const r = await refreshPodcast(db, url);
    return typeof r === "string" ? reply.code(400).send({ error: r }) : { id: r };
  });
  // LibriVox (public-domain audiobooks): search their catalogue; each book's RSS feed is then subscribed like any podcast.
  app.get<{ Querystring: { q?: string } }>("/api/librivox", async (req, reply) => {
    const q = (req.query.q ?? "").trim().slice(0, 100);
    if (!q) return [];
    try {
      const r = await guardedGet(`https://librivox.org/api/feed/audiobooks?format=json&limit=30&title=${encodeURIComponent("^" + q)}`);
      if (!r.ok) return [];
      const j = (await r.json()) as { books?: { title: string; url_rss: string; totaltime?: string; authors?: { first_name: string; last_name: string }[] }[] };
      return (j.books ?? []).map((b) => ({ title: b.title, rss: b.url_rss, time: b.totaltime ?? "", author: (b.authors ?? []).map((a) => `${a.first_name} ${a.last_name}`.trim()).join(", ") }));
    } catch { return reply.code(502).send({ error: "LibriVox did not answer" }); }
  });
  app.delete<{ Params: { id: string } }>("/api/podcasts/:id", async (req, reply) => !adminOnly(req, reply) ? reply : db.prepare("DELETE FROM podcasts WHERE id = ?").run(Number(req.params.id)).changes ? { ok: true } : reply.code(404).send());
  app.post<{ Params: { id: string } }>("/api/podcasts/:id/refresh", async (req, reply) => {
    const p = db.prepare("SELECT url FROM podcasts WHERE id = ?").get(Number(req.params.id)) as { url: string } | undefined;
    if (!p) return reply.code(404).send();
    const r = await refreshPodcast(db, p.url);
    return typeof r === "string" ? reply.code(502).send({ error: r }) : { ok: true };
  });
  app.get<{ Params: { id: string } }>("/api/podcasts/:id", async (req, reply) => {
    const id = Number(req.params.id), prof = req.principal!.profile;
    const p = db.prepare("SELECT id, title, image, url LIKE 'https://librivox.org/%' AS book FROM podcasts WHERE id = ?").get(id) as { book: number } | undefined;
    if (!p) return reply.code(404).send();
    const episodes = db.prepare(`SELECT e.id, e.title, e.pub, e.duration, e.desc, pr.pos, pr.duration AS pdur FROM podcast_episodes e
      LEFT JOIN podcast_progress pr ON pr.episode_id = e.id AND pr.profile_id = ? WHERE e.podcast_id = ? ORDER BY ${p?.book ? "e.id ASC" : "e.pub DESC, e.id DESC"} LIMIT 200`).all(prof, id);
    const POD_SIGN = 2_000_000_000; // keeps podcast signatures apart from media ids; <audio> cannot send a header
    return { ...p, episodes: (episodes as { id: number }[]).map((e) => { const { exp, sig } = auth.signStream(POD_SIGN + e.id, 6 * 3600); return { ...e, src: `/api/podcasts/episodes/${e.id}/audio?exp=${exp}&sig=${sig}` }; }) };
  });
  app.put<{ Params: { id: string }; Body: { pos?: number; duration?: number } }>("/api/podcasts/episodes/:id/progress", async (req, reply) => {
    const c = cleanProgress(req.body?.pos, req.body?.duration);
    if (!c) return reply.code(400).send({ error: "expected {pos, duration} in seconds" });
    const id = Number(req.params.id);
    if (!db.prepare("SELECT 1 FROM podcast_episodes WHERE id = ?").get(id)) return reply.code(404).send();
    db.prepare("INSERT INTO podcast_progress (profile_id, episode_id, pos, duration, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET pos = excluded.pos, duration = excluded.duration, updated = excluded.updated").run(req.principal!.profile, id, c.pos, c.duration, Date.now());
    return { ok: true };
  });
  app.get<{ Params: { id: string }; Querystring: { exp?: string; sig?: string } }>("/api/podcasts/episodes/:id/audio", async (req, reply) => {
    const { exp, sig } = req.query;
    if (!(sig && auth.verifyStream(2_000_000_000 + Number(req.params.id), Number(exp), sig)) && !auth.authenticate(bearer(req.headers.authorization))) return reply.code(401).send({ error: "unauthorized" });
    const e = db.prepare("SELECT url FROM podcast_episodes WHERE id = ?").get(Number(req.params.id)) as { url: string } | undefined;
    if (!e) return reply.code(404).send();
    try {
      const r = await (o.podcastAudioFetch ?? guardedGet)(e.url, req.headers.range ? { range: req.headers.range } : {}, 30_000);
      if (!r.body || r.status >= 400) {
        void r.body?.cancel().catch(() => {});
        return reply.code(502).send({ error: "episode unavailable" });
      }
      // upstream is untrusted: only audio types pass through, anything else is an opaque download that is never sniffed into HTML
      const ct = r.headers.get("content-type") ?? "";
      reply.header("content-type", /^audio\/[\w.+-]+$/i.test(ct.split(";")[0].trim()) ? ct : "application/octet-stream");
      reply.header("x-content-type-options", "nosniff");
      reply.header("content-security-policy", "sandbox; default-src 'none'");
      for (const k of ["content-length", "content-range", "accept-ranges"]) { const v = r.headers.get(k); if (v) reply.header(k, v); }
      // Fastify cancels Web streams on implicit HEAD, but drains Node streams.
      return reply.code(r.status === 206 ? 206 : 200).send(req.method === "HEAD" ? r.body : Readable.fromWeb(r.body as never));
    } catch (err) { return reply.code(502).send({ error: (err as Error).message }); }
  });

  app.get("/api/health", async () => ({ ok: true }));
  // Admin: free space where the data and the media live, so a filling disk is seen before it stops the server.
  app.get("/api/storage", async (req, reply) => adminOnly(req, reply) ? { data: space(o.dataDir), media: space(o.mediaRoot), backup: getSetting(db, "backup_last") ?? null } : reply);
  app.get("/api/openapi.json", async () => buildSpec(routeList, PUBLIC_ROUTES, "1"));
  // Favourite channels: the whole set is replaced on save (a few dozen short keys at most).
  app.get("/api/tv/favs", async (req) => (db.prepare("SELECT k FROM channel_favs WHERE profile_id = ? ORDER BY k").all(req.principal!.profile) as { k: string }[]).map((r) => r.k));
  app.put<{ Body: unknown }>("/api/tv/favs", async (req, reply) => {
    if (!Array.isArray(req.body) || req.body.length > 1000 || !req.body.every((k) => typeof k === "string" && /^[tl]\d{1,9}$/.test(k))) return reply.code(400).send({ error: "expected a list of t<id>/l<id> keys" });
    const pid = req.principal!.profile;
    db.exec("BEGIN");
    db.prepare("DELETE FROM channel_favs WHERE profile_id = ?").run(pid);
    const ins = db.prepare("INSERT OR IGNORE INTO channel_favs (profile_id, k) VALUES (?, ?)");
    for (const k of req.body as string[]) ins.run(pid, k);
    db.exec("COMMIT");
    return { ok: true };
  });
  app.get("/api/me", async (req) => {
    const r = db.prepare("SELECT name, pin, kids FROM profiles WHERE id = ?").get(req.principal!.profile) as { name: string; pin: string | null; kids: number } | undefined;
    return { ...req.principal, profileName: r?.name ?? "Profile", profileKids: r ? !!r.kids : null, locked: !!r?.pin };
  });

  const playing = new NowPlaying();
  const hook = (event: Parameters<typeof emit>[1], data: unknown) => { emit(db, event, data).catch(() => {}); };
  const stops = watchStops(playing, (p) => hook("playback.stop", { mediaId: p.mediaId, title: p.title, profile: p.profile, seconds: Math.round((p.last - p.since) / 1000) }));
  app.addHook("onClose", async () => stops.close());
  // Admin only: who is playing right now, and the latest watch activity of every profile.
  app.get("/api/activity", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const pname = db.prepare("SELECT name FROM profiles WHERE id = ?"), dname = db.prepare("SELECT name FROM devices WHERE id = ?");
    const now = playing.active().map((p) => ({
      profile: (pname.get(p.profile) as { name: string } | undefined)?.name ?? "?", title: p.title, since: p.since,
      device: p.key === "admin" ? "Admin token" : (dname.get(Number(p.key.slice(1))) as { name: string } | undefined)?.name ?? "device",
    })).sort((a, b) => b.since - a.since);
    const recent = db.prepare(`SELECT pr.name profile, m.title, m.season, m.episode, p.pos, p.duration, p.watched = 1 watched, p.updated
      FROM progress p JOIN media m ON m.id = p.media_id JOIN profiles pr ON pr.id = p.profile_id ORDER BY p.updated DESC LIMIT 50`).all();
    return { now, recent };
  });
  // --- invites: an admin shares a link; the new person redeems it for a device token on a profile (so library/rating limits come from that profile) ---
  initInvites(db);
  app.get("/api/invites", async (req, reply) => adminOnly(req, reply) ? listInvites(db) : reply);
  app.post<{ Body: { profileId?: number; label?: string; hours?: number; maxUses?: number } }>("/api/invites", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return createInvite(db, { ...req.body, profileId: Number(req.body?.profileId) }) ?? reply.code(400).send({ error: "unknown profile" });
  });
  app.delete<{ Params: { id: string } }>("/api/invites/:id", async (req, reply) => !adminOnly(req, reply) ? reply : revokeInvite(db, Number(req.params.id)) ? { ok: true } : reply.code(404).send());
  app.post<{ Body: { code?: string; name?: string } }>("/api/invites/redeem", async (req, reply) =>
    redeemInvite(db, String(req.body?.code ?? ""), String(req.body?.name ?? "")) ?? reply.code(404).send({ error: "this invite is invalid, expired or already used" }));

  // --- pairing -----------------------------------------------------------
  // Per-IP limits are applied in the onRequest hook above; pending pairings are capped (20) and polling needs a 128-bit secret.
  app.post<{ Body: { name?: string } }>("/api/pair/start", async (req, reply) => {
    try { return auth.startPairing(String(req.body?.name ?? "")); }
    catch { return reply.code(429).send({ error: "too many pending pairings" }); }
  });
  app.post<{ Body: { code?: string; pollSecret?: string } }>("/api/pair/poll", async (req) =>
    auth.poll(String(req.body?.code ?? ""), String(req.body?.pollSecret ?? "")));
  app.post<{ Body: { code?: string; profileId?: number } }>("/api/pair/approve", async (req, reply) =>
  {
    // A paired device can approve more devices, but only into its own profile; choosing another one is the admin's call.
    const profile = req.principal?.kind === "admin" ? Number(req.body?.profileId ?? req.principal.profile) : req.principal!.profile;
    if (!db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(profile)) return reply.code(400).send({ error: "unknown profile" });
    return auth.approve(String(req.body?.code ?? ""), profile, req.principal?.kind === "admin" && profile === 1) ?? reply.code(404).send({ error: "unknown or expired code" });
  });
  // Other profiles' devices are not listed: only the admin sees them all.
  // Continue on another device: the web UI posts what it is playing to a paired device (same profile, or admin); that device polls and takes it once.
  const handoffs = new Map<number, { itemId: number; pos: number; at: number }>();
  app.post<{ Body: { deviceId?: number; itemId?: number; pos?: number } }>("/api/handoff", async (req, reply) => {
    const { deviceId, itemId, pos } = req.body ?? {};
    const d = db.prepare("SELECT profile_id FROM devices WHERE id = ?").get(Number(deviceId)) as { profile_id: number } | undefined;
    if (!d || !Number.isInteger(itemId) || !db.prepare("SELECT 1 FROM media WHERE id = ?").get(itemId as number)) return reply.code(400).send({ error: "unknown device or item" });
    if (req.principal!.kind !== "admin" && d.profile_id !== req.principal!.profile) return reply.code(403).send({ error: "not your device" });
    handoffs.set(Number(deviceId), { itemId: itemId!, pos: Math.max(0, Number(pos) || 0), at: Date.now() });
    return { ok: true };
  });
  app.get("/api/handoff", async (req) => {
    const id = req.principal?.id, h = id === undefined ? undefined : handoffs.get(id);
    if (req.method !== "HEAD" && id !== undefined) handoffs.delete(id);
    return h && Date.now() - h.at < 120_000 ? { itemId: h.itemId, pos: h.pos } : {};
  });
  app.get("/api/devices", async (req) => req.principal!.kind === "admin" ? auth.devices() : (auth.devices() as { profile_id: number }[]).filter((d) => d.profile_id === req.principal!.profile));

  // --- admin PIN: lets the web UI lock "browse as" so a kid on the admin's browser cannot switch back. Real isolation is a
  // device token bound to a kids profile; this is a convenience lock for the shared browser. ---------------------------
  app.get("/api/pin", async (req, reply) => adminOnly(req, reply) ? { set: !!getSetting(db, "admin_pin") } : reply);
  app.put<{ Body: { pin?: string | null } }>("/api/pin", async (req, reply) => {
    if (!adminOnly(req, reply) || req.principal!.profile !== 1) return req.principal?.kind === "admin" ? reply.code(403).send({ error: "switch to the admin profile first" }) : reply;
    const pin = req.body?.pin;
    if (pin === null) { db.prepare("DELETE FROM settings WHERE k = 'admin_pin'").run(); return { set: false }; }
    if (!validPin(pin)) return reply.code(400).send({ error: "PIN must be 4 to 8 digits" });
    setSetting(db, "admin_pin", await hashPin(pin));
    return { set: true };
  });
  app.post<{ Body: { pin?: string } }>("/api/pin/verify", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!pinTries.hit(req.ip)) return tooMany(reply);
    const stored = getSetting(db, "admin_pin");
    if (!stored) return { ok: true };
    return validPin(req.body?.pin) && await checkPin(req.body!.pin!, stored) ? { ok: true } : reply.code(403).send({ error: "wrong PIN" });
  });

  // --- TV channels (programme computed from the clock; clients play the item with playback `start` = offset) ----------
  const tvAt = (q: { at?: string }) => (Number(q.at) > 0 ? Number(q.at) : Date.now());
  const tvInit = () => { if (!getSetting(db, "tv_generated")) { generateChannels(db); setSetting(db, "tv_generated", "1"); } };
  app.get<{ Querystring: { at?: string; hours?: string } }>("/api/tv/guide", async (req) => {
    tvInit();
    const hours = Math.min(12, Math.max(1, Number(req.query.hours) || 3));
    return guideFor(db, req.principal!.profile, tvAt(req.query), hours * 3_600_000);
  });
  app.get<{ Params: { id: string }; Querystring: { at?: string } }>("/api/tv/now/:id", async (req, reply) =>
    nowOn(db, Number(req.params.id), req.principal!.profile, tvAt(req.query)) ?? reply.code(404).send({ error: "nothing on this channel" }));
  app.get("/api/tv/channels", async (req, reply) => adminOnly(req, reply) ? channels(db, true) : reply);
  app.post("/api/tv/channels/generate", async (req, reply) => adminOnly(req, reply) ? { created: generateChannels(db) } : reply);
  app.post<{ Body: { name?: string; source?: unknown; number?: number } }>("/api/tv/channels", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const src = parseSource(req.body?.source), name = String(req.body?.name ?? "").trim().slice(0, 60);
    if (typeof src === "string" || !name) return reply.code(400).send({ error: typeof src === "string" ? src : "name required" });
    const num = Number(req.body?.number) > 0 ? Math.trunc(Number(req.body!.number)) : ((db.prepare("SELECT max(number) n FROM channels").get() as { n: number | null }).n ?? 0) + 1;
    try { const id = Number(db.prepare("INSERT INTO channels (number, name, source, epoch) VALUES (?, ?, ?, ?)").run(num, name, JSON.stringify(src), EPOCH).lastInsertRowid); return channelById(db, id); }
    catch { return reply.code(409).send({ error: "a channel with this source exists" }); }
  });
  app.put<{ Params: { id: string }; Body: { name?: string; number?: number; hidden?: boolean } }>("/api/tv/channels/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const c = channelById(db, Number(req.params.id)), b = req.body ?? {};
    if (!c) return reply.code(404).send();
    db.prepare("UPDATE channels SET name = ?, number = ?, hidden = ? WHERE id = ?").run(
      typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 60) : c.name, Number(b.number) > 0 ? Math.trunc(Number(b.number)) : c.number, (b.hidden ?? c.hidden) ? 1 : 0, c.id);
    return channelById(db, c.id);
  });
  app.delete<{ Params: { id: string } }>("/api/tv/channels/:id", async (req, reply) =>
    adminOnly(req, reply) ? (db.prepare("DELETE FROM channels WHERE id = ?").run(Number(req.params.id)).changes ? { ok: true } : reply.code(404).send()) : reply);

  // --- Live TV sources (admin only; credentials are write-only) ---------------
  app.get("/api/live/sources", async (req, reply) => adminOnly(req, reply) ? liveSources(db) : reply);
  app.post("/api/live/sources", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const i = parseSourceInput(req.body);
    return typeof i === "string" ? reply.code(400).send({ error: i }) : addSource(db, i);
  });
  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/live/sources/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const r = updateSource(db, Number(req.params.id), req.body ?? {});
    return r === undefined ? reply.code(404).send() : typeof r === "string" ? reply.code(400).send({ error: r }) : r;
  });
  app.delete<{ Params: { id: string } }>("/api/live/sources/:id", async (req, reply) =>
    adminOnly(req, reply) ? (deleteSource(db, Number(req.params.id)) ? { ok: true } : reply.code(404).send()) : reply);
  app.get<{ Querystring: { at?: string; hours?: string; group?: string; q?: string; ids?: string; radio?: string; offset?: string; limit?: string } }>("/api/live/guide", async (req) => {
    const q = req.query;
    return liveGuide(db, { at: tvAt(q), windowMs: Math.min(12, Math.max(1, Number(q.hours) || 3)) * 3_600_000, group: q.group || undefined, q: q.q || undefined, radio: q.radio === "only" || q.radio === "no" ? q.radio : undefined,
      ids: q.ids ? q.ids.split(",").map(Number).slice(0, 500) : undefined, offset: Number(q.offset) || 0, limit: Number(q.limit) || 200 });
  });
  app.get("/api/live/channels", async (req, reply) => adminOnly(req, reply) ? liveChannels(db, true) : reply);

  app.post("/api/live/discover", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const out = [];
    for (const url of await discoverHdhr()) { try { out.push(await hdhrInfo(url)); } catch { /* not answering over http */ } }
    return out;
  });
  app.post<{ Params: { id: string } }>("/api/live/sources/:id/refresh", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!liveSources(db).some((x) => x.id === Number(req.params.id))) return reply.code(404).send();
    try { return await refreshSource(db, Number(req.params.id)); }
    catch (e) { return reply.code(502).send({ error: `could not read the provider: ${(e as Error).message}` }); }
  });
  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/live/channels/:id", async (req, reply) =>
    adminOnly(req, reply) ? (updateChannel(db, Number(req.params.id), req.body ?? {}) ?? reply.code(404).send()) : reply);
  app.post("/api/live/radio/check", async (req, reply) => adminOnly(req, reply) ? hideDeadRadio(db, o.ffmpeg) : reply);
  // Tune a live channel. The provider URL (and any credentials in it) is built here and only ever handed to ffmpeg.
  const LIVE_MAX = Math.max(1, Number(process.env.LIVE_MAX_PER_SOURCE) || 2);
  app.post<{ Params: { id: string }; Body: { replace?: string; audio?: number; sub?: number; direct?: boolean } }>("/api/live/channels/:id/playback", async (req, reply) => {
    const r = await resolveStream(db, Number(req.params.id));
    if (r === undefined) return reply.code(404).send();
    if (typeof r === "string") return reply.code(403).send({ error: r });
    // A client that asks (the TV app) gets a public radio station's own address and plays it itself: no transcode, no traffic through this server.
    // Only for the playlist's own URL without credentials; anything else stays server-side so secrets never leave it.
    if (req.body?.direct === true && r.plain && /^radio/i.test((db.prepare("SELECT grp FROM live_channels WHERE id = ?").get(Number(req.params.id)) as { grp: string | null } | undefined)?.grp ?? "")) {
      const u = new URL(r.url);
      if (/^https?:$/.test(u.protocol) && !u.username && !u.password && !u.search && !u.hash) {
        if (typeof req.body?.replace === "string") hls.stop(req.body.replace);
        return { mode: "direct", live: true, url: r.url, sid: null, audioTracks: [], subTracks: [], audioSel: null, subSel: null };
      }
    }
    if (typeof req.body?.replace === "string") hls.stop(req.body.replace);
    const tag = `live${r.sourceId}`;
    if (hls.countTag(tag) >= (r.maxConn ?? LIVE_MAX)) return reply.code(409).send({ error: "all tuners busy" });
    const stream = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) < 64 ? (v as number) : undefined; // an input stream number picked from the track list
    const audio = stream(req.body?.audio), sub = stream(req.body?.sub);
    const s = hls.startLive(r.url, tag, { audio, sub });
    if (!(await hls.waitFor(s, "index.m3u8", 20_000))) {
      const why = s.failed ?? "no signal";
      hls.stop(s.sid);
      return reply.code(/503/.test(why) ? 409 : 502).send({ error: /503/.test(why) ? "all tuners busy" : "the channel did not start" });
    }
    return { mode: "hls", live: true, url: `/api/hls/${s.sid}/index.m3u8`, sid: s.sid, audioTracks: s.audio ?? [], subTracks: s.subs ?? [], audioSel: audio ?? s.audio?.[0]?.index ?? null, subSel: sub ?? null };
  });

  // Radio "now playing" (ICY metadata). Only channels in a "Radio..." group are probed, so TV channels never cost a provider connection.
  const npCache = new Map<number, { at: number; title: string | null }>();
  app.get<{ Params: { id: string } }>("/api/live/channels/:id/nowplaying", async (req) => {
    const id = Number(req.params.id), hit = npCache.get(id);
    if (hit && Date.now() - hit.at < 15_000) return { title: hit.title };
    const g = db.prepare("SELECT grp FROM live_channels WHERE id = ?").get(id) as { grp: string | null } | undefined;
    let title: string | null = null;
    if (/^radio/i.test(g?.grp ?? "")) { const r = await resolveStream(db, id); if (r && typeof r !== "string") title = await icyTitle(r.url); }
    npCache.set(id, { at: Date.now(), title });
    if (npCache.size > 500) npCache.clear();
    return { title };
  });

  // --- agents: a member's desktop app dials out to us and answers for their HDHomeRun (it transcodes there, saving their upload) ---------
  initAgents(db);
  const agents = new AgentHub();
  let relayKey = getSetting(db, "agent_relay_key");
  if (!relayKey) setSetting(db, "agent_relay_key", (relayKey = newRelayKey()));
  const agentMeta = (v: unknown) => { try { const m = JSON.parse(String(v)) as Record<string, unknown>; return { length: typeof m.length === "number" && Number.isSafeInteger(m.length) && m.length >= 0 ? m.length : undefined, range: typeof m.range === "string" ? m.range.slice(0, 80) : undefined, modified: typeof m.modified === "string" ? m.modified.slice(0, 40) : undefined }; } catch { return {}; } };
  const agentOf = (req: { ip: string; headers: { authorization?: string } }, reply: { code: (n: number) => { send: (x: unknown) => unknown } }, markSeen = true) => {
    if (badAuth.blocked(req.ip)) return void tooMany(reply);
    const a = agentByToken(db, bearer(req.headers.authorization));
    if (!a) { badAuth.hit(req.ip); return void reply.code(401).send({ error: "unauthorized" }); }
    if (markSeen) db.prepare("UPDATE agents SET last_seen = ? WHERE id = ?").run(Date.now(), a.id);
    return a;
  };
  app.get("/api/agent/poll", async (req, reply) => {
    const head = req.method === "HEAD";
    const a = agentOf(req, reply, !head);
    if (!a) return reply;
    // HEAD cannot deliver a queued job and must leave the waiting GET alone.
    if (head) return reply.code(204).send();
    const gone = new AbortController();
    req.raw.on("close", () => gone.abort());
    return (await agents.poll(a.id, 25_000, gone.signal)) ?? reply.code(204).send();
  });
  // The agent streams the response body in; the server hands it on to whoever asked (ffmpeg, usually).
  app.post<{ Params: { id: string } }>("/api/agent/jobs/:id", async (req, reply) => {
    const a = agentOf(req, reply);
    if (!a) return reply;
    const src = req.body as Readable;
    const h = req.headers;
    if (!agents.answer(a.id, req.params.id, ((s) => (s >= 100 && s <= 599 ? s : 200))(Math.trunc(Number(h["x-status"]))), String(h["x-type"] || "application/octet-stream").slice(0, 100), src, agentMeta(h["x-meta"]))) { src.resume(); return reply.code(410).send({ error: "no such request" }); }
    await finished(src).catch(() => { /* the viewer left or the agent dropped */ });
    return reply.raw.destroyed ? reply : { ok: true };
  });
  // Server-side only: ffmpeg, the lineup import and the rclone mount of a shared folder read an agent here. The key is in the path, so it is a capability like an HLS session id.
  // Only our own ffmpeg/rclone call it, from this machine. A tunnel or reverse proxy also connects from loopback, but it adds forwarding headers, so those are refused too.
  const localCall = (req: FastifyRequest) => /^(::1|127\.|::ffff:127\.)/.test(req.raw.socket.remoteAddress ?? "") && !req.headers["x-forwarded-for"] && !req.headers["cf-connecting-ip"] && !req.headers["cf-ray"] && !req.headers["forwarded"] && !req.headers["x-real-ip"];
  const relay = async (req: FastifyRequest<{ Params: { key: string; id: string; "*": string } }>, reply: FastifyReply) => {
    if (!localCall(req)) return reply.code(404).send();
    if (badAuth.blocked(req.ip)) return tooMany(reply);
    if (!sameKey(req.params.key, relayKey!)) { badAuth.hit(req.ip); return reply.code(404).send(); }
    const rest = req.params["*"] ?? "", raw = req.raw.url!.split("?")[0].split(`/${req.params.id}/`).slice(1).join(`/${req.params.id}/`); // still percent-encoded
    let plain = "";
    try { plain = decodeURIComponent(raw); } catch { /* falls through to bad path */ }
    if (!/^(hdhr|fs)\/[\w.~%!$&'()*+,;=:@\/-]*$/.test(raw) || !rest || plain.split("/").includes("..") || plain.includes("\u0000")) return reply.code(400).send({ error: "bad path" });
    const range = typeof req.headers.range === "string" && /^bytes=\d*-\d*$/.test(req.headers.range) ? req.headers.range : undefined;
    try {
      const r = await agents.request(Number(req.params.id), "/" + raw, { method: req.method === "HEAD" ? "HEAD" : "GET", range });
      req.raw.on("close", r.cancel);
      reply.code(r.status).header("content-type", r.type).header("accept-ranges", "bytes");
      if (r.meta.range) reply.header("content-range", r.meta.range);
      if (r.meta.modified) reply.header("last-modified", r.meta.modified);
      if (req.method === "HEAD") { r.cancel(); return reply.header("content-length", r.meta.length ?? 0).send(); }
      if (r.meta.length !== undefined) reply.header("content-length", r.meta.length);
      return reply.send(r.body);
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  };
  app.head<{ Params: { key: string; id: string; "*": string } }>("/agent-relay/:key/:id/*", relay); // declared first so Fastify keeps our content-length
  app.get<{ Params: { key: string; id: string; "*": string } }>("/agent-relay/:key/:id/*", relay);
  app.get("/api/agents", async (req, reply) => !adminOnly(req, reply) ? reply : (db.prepare("SELECT id, name, created, last_seen lastSeen FROM agents ORDER BY id").all() as { id: number }[]).map((a) => ({ ...a, online: agents.online(a.id) })));
  app.post<{ Body: { name?: unknown } }>("/api/agents", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const a = createAgent(db, String(req.body?.name ?? ""));
    return a ?? reply.code(400).send({ error: "name required" });
  });
  // New relay key (e.g. after it may have leaked): the stored live-source and shared-folder URLs carry it, so they are rewritten and the folders remounted.
  app.post("/api/agents/rotate-key", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const old = relayKey!, fresh = newRelayKey();
    db.prepare("UPDATE live_sources SET url = replace(url, ?, ?) WHERE url LIKE ?").run(`/agent-relay/${old}/`, `/agent-relay/${fresh}/`, `%/agent-relay/${old}/%`);
    if (o.mounts) for (const r of listRemotes(db)) {
      try {
        const row = db.prepare("SELECT cfg FROM remotes WHERE id = ?").get(r.id) as { cfg: string }, cfg = unseal(o.dataDir, row.cfg);
        if (!cfg.url?.includes(`/agent-relay/${old}/`)) continue;
        db.prepare("UPDATE remotes SET cfg = ? WHERE id = ?").run(seal(o.dataDir, { ...cfg, url: cfg.url.replace(`/agent-relay/${old}/`, `/agent-relay/${fresh}/`) }), r.id);
        o.mounts.mount(r).catch(() => {});
      } catch { /* unreadable remote: left alone */ }
    }
    setSetting(db, "agent_relay_key", fresh); relayKey = fresh;
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>("/api/agents/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const id = Number(req.params.id);
    if (o.mounts) for (const r of listRemotes(db)) { // folders this agent shared: unmount them and drop their libraries, so no rclone cache or mount is left behind
      let url = ""; try { url = unseal(o.dataDir, (db.prepare("SELECT cfg FROM remotes WHERE id = ?").get(r.id) as { cfg: string }).cfg).url ?? ""; } catch { /* unreadable: leave it */ }
      if (!url.includes(`/agent-relay/`) || !new RegExp(`/agent-relay/[^/]+/${id}/fs/`).test(url)) continue;
      for (const l of listLibraries(db)) if (l.path === o.mounts.mountPoint(r.id) || l.path.startsWith(o.mounts.mountPoint(r.id) + "/")) deleteLibrary(db, l.id);
      await o.mounts.unmount(r.id);
      deleteRemote(db, r.id);
    }
    return deleteAgent(db, id) ? { ok: true } : reply.code(404).send();
  });
  // Add the agent's HDHomeRun as a normal live source (its address is the loopback relay above) and import the lineup.
  app.post<{ Params: { id: string } }>("/api/agents/:id/hdhomerun", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const id = Number(req.params.id), name = agentName(db, id);
    if (!name) return reply.code(404).send();
    const src = addSource(db, { type: "hdhomerun", name: `${name} (HDHomeRun)`, url: `http://127.0.0.1:${o.port ?? 8080}/agent-relay/${relayKey}/${id}/hdhr`, username: null, password: null, epgUrl: null, content: null });
    try { return { source: src.id, ...(await refreshSource(db, src.id)) }; }
    catch (e) { deleteSource(db, src.id); return reply.code(502).send({ error: (e as Error).message }); }
  });

  // Folders the member picked in their app: the app lists them, we mount each through the relay with rclone's http backend (read-only).
  app.get<{ Params: { id: string } }>("/api/agents/:id/folders", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    try {
      const r = await agents.request(Number(req.params.id), "/fs/index.json");
      const chunks: Buffer[] = []; for await (const c of r.body) chunks.push(c as Buffer);
      const names = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      return { folders: Array.isArray(names) ? names.filter((n): n is string => typeof n === "string").slice(0, 50) : [] };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });
  app.post<{ Params: { id: string }; Body: { folder?: unknown; categoryId?: unknown } }>("/api/agents/:id/folders", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!o.mounts) return reply.code(501).send({ error: "remote shares need rclone and FUSE (see docs/external-libraries.md)" });
    const id = Number(req.params.id), who = agentName(db, id), folder = String(req.body?.folder ?? "");
    if (!who || !/^[\w .()-]{1,60}$/.test(folder)) return reply.code(400).send({ error: "bad folder" });
    const p = parseRemote({ name: `${who} / ${folder}`, type: "http", url: `http://127.0.0.1:${o.port ?? 8080}/agent-relay/${relayKey}/${id}/fs/${encodeURIComponent(folder)}/` });
    if (typeof p === "string") return reply.code(400).send({ error: p });
    const r = addRemote(db, o.dataDir, p);
    if (typeof r === "string") return reply.code(400).send({ error: r });
    try { await o.mounts.mount(r); } catch (e) { deleteRemote(db, r.id); return reply.code(502).send({ error: `could not connect: ${(e as Error).message}` }); }
    const lib = addLibrary(db, [o.mediaRoot, o.mounts.dir], { name: r.name, path: o.mounts.mountPoint(r.id), categoryId: req.body?.categoryId as number | undefined });
    return { remote: r.id, library: typeof lib === "string" ? undefined : lib, libraryError: typeof lib === "string" ? lib : undefined };
  });

  // Keep lineups and guides fresh: hourly check, refresh sources older than 12 h. Failures are retried on the next tick.
  const liveTimer = setInterval(async () => {
    for (const x of liveSources(db)) if (x.enabled && (x.refreshedAt ?? 0) < Date.now() - 12 * 3_600_000) { try { await refreshSource(db, x.id); } catch { /* provider down; try again next hour */ } }
  }, 3_600_000);
  liveTimer.unref();
  app.addHook("onClose", async () => clearInterval(liveTimer));

  // --- DVR: record guide programmes (one-off or every airing of a series) to <media root>/Recordings; the library scan then lists them as videos ---
  initRecordings(db);
  const recorder = new Recorder({
    db, dir: join(o.mediaRoot, "Recordings"), ffmpeg, dflt: LIVE_MAX,
    resolve: async (id) => { const r = await resolveStream(db, id); return r && typeof r === "object" ? { url: r.url, sourceId: r.sourceId } : r; },
    viewers: (sid) => hls.countTag(`live${sid}`),
    onDone: () => { void scanAsync(db, o.mediaRoot).catch(() => { /* library offline: the next scan picks the file up */ }); },
  });
  const recTimer = setInterval(() => void recorder.tick(), 15_000);
  recTimer.unref();
  app.addHook("onClose", async () => { clearInterval(recTimer); recorder.stopAll(); });
  app.get("/api/recordings", async (req, reply) => adminOnly(req, reply) ? { recordings: listRecordings(db), rules: listRules(db) } : reply);
  app.post<{ Body: { channelId?: number; title?: string; start?: number; stop?: number; series?: boolean; keep?: number; padBefore?: number; padAfter?: number; deleteWatched?: boolean } }>("/api/recordings", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const b = req.body ?? {}, title = String(b.title ?? "").trim().slice(0, 200), now = Date.now();
    if (!Number.isInteger(b.channelId) || !title || !Number.isFinite(b.start) || !Number.isFinite(b.stop)) return reply.code(400).send({ error: "channelId, title, start and stop are required" });
    const start = Math.floor(b.start!), stop = Math.floor(b.stop!);
    if (stop <= start || stop - start > 12 * 3_600_000 || stop <= now) return reply.code(400).send({ error: "the programme must end in the future and last at most 12 hours" });
    const opts = parseRuleOpts(b as Record<string, unknown>);
    const booking = { channelId: b.channelId!, title, start, stop };
    const r = b.series
      ? addSeriesRecording(db, booking, opts, LIVE_MAX)
      : addRecording(db, { ...booking, padBefore: opts.padBefore, padAfter: opts.padAfter }, LIVE_MAX);
    if (r === "no channel") return reply.code(404).send({ error: "unknown channel" });
    if (r === "no tuners") return reply.code(409).send({ error: "not enough tuners free at that time" });
    if (r === "duplicate") return reply.code(409).send({ error: "already scheduled" });
    if (r.start <= now) void recorder.tick();
    return r;
  });
  app.delete<{ Params: { id: string } }>("/api/recordings/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const id = Number(req.params.id);
    if (recorder.cancel(id)) return { ok: true };
    return db.prepare("DELETE FROM recordings WHERE id = ?").run(id).changes ? { ok: true } : reply.code(404).send(); // finished entries are just removed from the list; the video stays in the library
  });
  app.delete<{ Params: { id: string } }>("/api/recordings/rules/:id", async (req, reply) => !adminOnly(req, reply) ? reply : deleteRule(db, Number(req.params.id)) ? { ok: true } : reply.code(404).send());

  // --- profiles (admin manages; every other principal only sees its own) ----
  const profileRow = (r: Record<string, unknown>) => ({ id: r.id, name: r.name, kids: !!r.kids, maxRating: r.max_rating ?? null, types: r.libraries ? JSON.parse(r.libraries as string) : null, avatar: (r.avatar as string | null) ?? null, locked: !!r.pin, maxStreams: r.max_streams ?? null, maxHeight: r.max_height ?? null, hoursFrom: r.hours_from ?? null, hoursTo: r.hours_to ?? null });
  app.get("/api/profiles", async (req, reply) => adminOnly(req, reply) ? db.prepare("SELECT * FROM profiles ORDER BY id").all().map(profileRow) : reply);
  app.post<{ Body: unknown }>("/api/profiles", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const p = parseProfile(req.body);
    if (typeof p === "string" || !p.name) return reply.code(400).send({ error: typeof p === "string" ? p : "name required" });
    const id = Number(db.prepare("INSERT INTO profiles (name, kids, max_rating, libraries, avatar, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(p.name, p.kids ? 1 : 0, p.maxRating ?? null, p.types ? JSON.stringify(p.types) : null, p.avatar ?? null, Date.now()).lastInsertRowid);
    return profileRow(db.prepare("SELECT * FROM profiles WHERE id = ?").get(id) as never);
  });
  app.put<{ Params: { id: string }; Body: unknown }>("/api/profiles/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const id = Number(req.params.id), p = parseProfile(req.body);
    if (typeof p === "string") return reply.code(400).send({ error: p });
    const cur = db.prepare("SELECT * FROM profiles WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!cur) return reply.code(404).send();
    const lim = parseLimits((req.body ?? {}) as Record<string, unknown>);
    if (typeof lim === "string") return reply.code(400).send({ error: lim });
    const hf = lim.hoursFrom !== undefined ? lim.hoursFrom : (cur.hours_from as number | null), ht = lim.hoursTo !== undefined ? lim.hoursTo : (cur.hours_to as number | null);
    if ((hf == null) !== (ht == null) || (hf != null && hf === ht)) return reply.code(400).send({ error: "set both allowed hours, with different start and end" });
    for (const [col, k] of [["max_streams", "maxStreams"], ["max_height", "maxHeight"], ["hours_from", "hoursFrom"], ["hours_to", "hoursTo"]] as const)
      if (lim[k as keyof Limits] !== undefined) db.prepare(`UPDATE profiles SET ${col} = ? WHERE id = ?`).run(lim[k as keyof Limits] as number | null, id);
    if (id === 1 && (p.kids || p.maxRating || p.types)) return reply.code(400).send({ error: "the admin profile cannot be restricted" });
    db.prepare("UPDATE profiles SET name = ?, kids = ?, max_rating = ?, libraries = ?, avatar = ? WHERE id = ?").run(
      p.name ?? (cur.name as string), (p.kids ?? !!cur.kids) ? 1 : 0, p.maxRating !== undefined ? p.maxRating : (cur.max_rating as string | null),
      p.types !== undefined ? (p.types ? JSON.stringify(p.types) : null) : (cur.libraries as string | null),
      p.avatar !== undefined ? p.avatar : (cur.avatar as string | null), id);
    return profileRow(db.prepare("SELECT * FROM profiles WHERE id = ?").get(id) as never);
  });
  // Per-profile PIN: a device holding several saved profiles (the TV) must enter it before switching to one. A lock against
  // a child picking another saved profile on a shared TV; not isolation (the token is on the device). Admin profile uses /api/pin.
  app.put<{ Params: { id: string }; Body: { pin?: string | null } }>("/api/profiles/:id/pin", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const id = Number(req.params.id), pin = req.body?.pin;
    if (id === 1) return reply.code(400).send({ error: "use the admin PIN for the admin profile" });
    if (!db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(id)) return reply.code(404).send();
    if (pin !== null && !validPin(pin)) return reply.code(400).send({ error: "PIN must be 4 to 8 digits" });
    db.prepare("UPDATE profiles SET pin = ? WHERE id = ?").run(pin === null ? null : await hashPin(pin!), id);
    return { locked: pin !== null };
  });
  app.post<{ Body: { pin?: string } }>("/api/profile/pin/verify", async (req, reply) => {
    if (!pinTries.hit(req.ip)) return tooMany(reply);
    const stored = (db.prepare("SELECT pin FROM profiles WHERE id = ?").get(req.principal!.profile) as { pin: string | null } | undefined)?.pin;
    if (!stored) return { ok: true };
    return validPin(req.body?.pin) && await checkPin(req.body!.pin!, stored) ? { ok: true } : reply.code(403).send({ error: "wrong PIN" });
  });
  app.delete<{ Params: { id: string } }>("/api/profiles/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const id = Number(req.params.id);
    if (id === 1) return reply.code(400).send({ error: "the admin profile cannot be deleted" });
    db.prepare("UPDATE devices SET profile_id = 1 WHERE profile_id = ?").run(id);
    return db.prepare("DELETE FROM profiles WHERE id = ?").run(id).changes ? { ok: true } : reply.code(404).send();
  });
  app.put<{ Params: { id: string }; Body: { profileId?: number; admin?: boolean; role?: string } }>("/api/devices/:id", async (req, reply) => {
    if (req.principal?.kind !== "admin") return reply.code(403).send({ error: "admin only" });
    const role = req.body?.role ?? (typeof req.body?.admin === "boolean" ? (req.body.admin ? "admin" : "device") : undefined);
    if (role !== undefined) { // promote / demote a paired device: only the admin token itself may
      if (!req.principal.root) return reply.code(403).send({ error: "only the admin token can change this" });
      if (role !== "admin" && role !== "manager" && role !== "device") return reply.code(400).send({ error: "role must be admin, manager or device" });
      return auth.setRole(Number(req.params.id), role) ? { ok: true } : reply.code(404).send();
    }
    const profile = Number(req.body?.profileId);
    if (!db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(profile)) return reply.code(400).send({ error: "unknown profile" });
    return auth.setProfile(Number(req.params.id), profile) ? { ok: true } : reply.code(404).send();
  });
  app.delete<{ Params: { id: string } }>("/api/devices/:id", async (req, reply) => {
    if (req.principal?.kind !== "admin") return reply.code(403).send({ error: "admin only" });
    return auth.revoke(Number(req.params.id)) ? { ok: true } : reply.code(404).send();
  });

  // --- library -----------------------------------------------------------
  app.get("/api/library/duplicates", async (req, reply) => !adminOnly(req, reply) ? reply : findDuplicates(db.prepare("SELECT id, title, artist, duration, size, path FROM media WHERE kind = 'audio' AND missing = 0").all() as never[]));
  // Measures loudness for music without ReplayGain tags (a few files per call; the web UI repeats it while the count stays above 0).
  app.post("/api/library/loudness", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const done = await measureLoudness(db, 10);
    const left = (db.prepare("SELECT count(*) c FROM media WHERE kind = 'audio' AND missing = 0 AND gain IS NULL AND gain_src IS NULL").get() as { c: number }).c;
    return { measured: done, remaining: left };
  });
  app.get("/api/library/issues", async () => libraryIssues(db));
  // --- backup / restore / cache (admin only: the backup holds device token hashes) ---------
  // A manager may use the library-content tools below; everything touching security or infrastructure stays admin-only.
  const MANAGER_OK = /^\/api\/(collections|podcasts|librivox|storage|activity|tv\/channels|live\/|recordings|library\/|upload|tmdb\/search|media\/:id\/(match|edits|merge|split|rename|markers)|categories|libraries|scan|rip|metadata\/refresh)/;
  const adminOnly = (req: { principal?: { kind: string }; routeOptions?: { url?: string } }, reply: { code: (n: number) => { send: (x: unknown) => unknown } }) =>
    req.principal?.kind === "admin" || (req.principal?.kind === "manager" && MANAGER_OK.test(req.routeOptions?.url ?? "")) ? true : (reply.code(403).send({ error: "admin only" }), false);
  app.get("/api/backup", async (req, reply) => (adminOnly(req, reply) ? exportState(db) : reply));
  app.post("/api/backup", { bodyLimit: 64 << 20 }, async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const r = importState(db, req.body);
    return typeof r === "string" ? reply.code(400).send({ error: r }) : r;
  });
  app.post("/api/cache/clear", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    let removed = 0;
    for (const sub of ["img", "subs", "art"]) for (const f of readdirSync(join(o.dataDir, sub))) { rmSync(join(o.dataDir, sub, f), { force: true, recursive: true }); removed++; }
    return { removed };
  });
  // --- API keys: TMDB_API_KEY from the environment wins; otherwise the key an admin saved in Settings.
  let tmdbCache: { key: string; f: TmdbFetcher } | undefined;
  const tmdb = (): TmdbFetcher | undefined => {
    if (o.tmdb) return o.tmdb;
    const key = getSetting(db, "tmdb_api_key");
    if (!key) return undefined;
    if (tmdbCache?.key !== key) tmdbCache = { key, f: tmdbFetcher(key) };
    return tmdbCache.f;
  };
  app.get("/api/keys", async (req, reply) => adminOnly(req, reply) ? { tmdb: tmdb() ? (o.tmdb ? "env" : "saved") : "" } : reply);
  app.put<{ Body: { tmdbKey?: string | null } }>("/api/keys", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const k = req.body?.tmdbKey;
    if (k === null) setSetting(db, "tmdb_api_key", "");
    else if (typeof k === "string" && /^[\w.-]{16,}$/.test(k.trim())) setSetting(db, "tmdb_api_key", k.trim());
    else return reply.code(400).send({ error: "that does not look like a TMDB API key or read token" });
    return { tmdb: tmdb() ? (o.tmdb ? "env" : "saved") : "" };
  });

  // --- DNS filter: a NextDNS profile id (or a DoH URL). Only stored here; the TV browser asks NextDNS itself, nothing is relayed through this server.
  app.get("/api/dns", async () => ({ id: getSetting(db, "dns_filter") ?? "" }));
  app.put<{ Body: { id?: string } }>("/api/dns", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const v = String(req.body?.id ?? "").trim().toLowerCase();
    if (v && !/^[0-9a-f]{6}$/.test(v) && !/^https:\/\/[\w.-]+(\/[\w./-]*)?$/.test(v)) return reply.code(400).send({ error: "enter a NextDNS id (6 characters) or an https DNS-over-HTTPS address" });
    setSetting(db, "dns_filter", v);
    return { id: v };
  });

  // --- Updates: compares the running image version with the newest tag on the registry (cached an hour).
  let upd: { at: number; v: unknown } | undefined;
  app.get("/api/update", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!upd || Date.now() - upd.at > 3600_000) upd = { at: Date.now(), v: await checkUpdate(process.env.APP_VERSION || "dev") };
    return upd.v;
  });

  // --- Upload: admins stream a file (raw body) into a library folder. Written to a .part file first, so a dropped connection leaves no broken media.
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));
  // Android's HttpURLConnection labels even bodyless requests (the TV's DELETE /api/hls/:sid) form-encoded; without this they got 415 and the transcode kept running.
  app.addContentTypeParser("*", (_req, payload, done) => { payload.resume(); done(null, undefined); });
  app.post<{ Querystring: { library?: string; name?: string } }>("/api/upload", { bodyLimit: 200 * 1024 ** 3 }, async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const lib = db.prepare("SELECT path FROM libraries WHERE id = ?").get(Number(req.query.library)) as { path: string } | undefined;
    const name = uploadName(req.query.name);
    if (!lib) return reply.code(404).send({ error: "unknown library" });
    if (!name) return reply.code(400).send({ error: "bad file name" });
    try { accessSync(lib.path, constants.W_OK); } catch { return reply.code(403).send({ error: "that library folder is read-only: pick a writable one (see docs/unraid.md, Uploads)" }); }
    let dest = join(lib.path, name);
    for (let n = 1; existsSync(dest); n++) dest = join(lib.path, name.replace(/(\.[^.]*)?$/, ` (${n})$1`)); // never overwrite
    const part = dest + ".part";
    try { await pipeline(req.body as NodeJS.ReadableStream, createWriteStream(part)); renameSync(part, dest); }
    catch (e) { rmSync(part, { force: true }); return reply.code(500).send({ error: "upload failed: " + (e as Error).message }); }
    return { ok: true, name: basename(dest) };
  });

  // --- Sideloaded TV app: the server hands out the newest APK so a TV can update itself (see deploy/publish-tv.sh).
  const tvDir = join(o.dataDir, "apps");
  app.get("/api/app/tv", async (_req, reply) => {
    try { return JSON.parse(readFileSync(join(tvDir, "tv.json"), "utf8")); } catch { return reply.code(404).send({ error: "no TV app published" }); }
  });
  app.get("/api/app/tv.apk", async (_req, reply) => {
    if (!existsSync(join(tvDir, "tv.apk"))) return reply.code(404).send();
    return reply.type("application/vnd.android.package-archive").header("content-length", statSync(join(tvDir, "tv.apk")).size).send(createReadStream(join(tvDir, "tv.apk")));
  });

  // Windows desktop installer: same drop-folder idea (see deploy/publish-desktop.sh); the desktop app checks it on start.
  app.get("/api/app/desktop", async (_req, reply) => {
    try { return JSON.parse(readFileSync(join(tvDir, "desktop.json"), "utf8")); } catch { return reply.code(404).send({ error: "no desktop app published" }); }
  });
  app.get("/api/app/desktop.exe", async (_req, reply) => {
    if (!existsSync(join(tvDir, "desktop.exe"))) return reply.code(404).send();
    return reply.type("application/vnd.microsoft.portable-executable").header("content-length", statSync(join(tvDir, "desktop.exe")).size).send(createReadStream(join(tvDir, "desktop.exe")));
  });

  app.get("/api/app/phone", async (_req, reply) => {
    try { return JSON.parse(readFileSync(join(tvDir, "phone.json"), "utf8")); } catch { return reply.code(404).send({ error: "no phone app published" }); }
  });
  // The phone app APK: same idea, downloaded once from a browser (scp the build to data/apps/phone.apk).
  app.get("/api/app/phone.apk", async (_req, reply) => {
    if (!existsSync(join(tvDir, "phone.apk"))) return reply.code(404).send();
    return reply.type("application/vnd.android.package-archive").header("content-length", statSync(join(tvDir, "phone.apk")).size).send(createReadStream(join(tvDir, "phone.apk")));
  });

  // --- Remote access: admins start or stop a Cloudflare tunnel here. The saved mode brings it back after a restart.
  // Everything through the tunnel still needs a token or a paired device.
  app.get("/api/tunnel", async (req, reply) => adminOnly(req, reply) ? { available: !!o.tunnel, ...(o.tunnel?.status() ?? {}), hasToken: !!getSetting(db, "cf_token") } : reply);
  app.post<{ Body: { mode?: unknown; token?: unknown } }>("/api/tunnel", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!o.tunnel) return reply.code(400).send({ error: "Tunnels are not available on this server." });
    const { mode, token } = req.body ?? {};
    if (mode !== "quick" && mode !== "token") return reply.code(400).send({ error: "mode must be quick or token" });
    if (mode === "token" && typeof token === "string" && token.trim()) {
      if (!/^[\w=.-]{20,}$/.test(token.trim())) return reply.code(400).send({ error: "that does not look like a Cloudflare tunnel token" });
      setSetting(db, "cf_token", token.trim());
    }
    const saved = getSetting(db, "cf_token");
    if (mode === "token" && !saved) return reply.code(400).send({ error: "Paste the tunnel token from the Cloudflare dashboard first." });
    setSetting(db, "tunnel_mode", mode);
    return { available: true, ...o.tunnel.start(mode, mode === "token" ? saved : undefined), hasToken: !!saved };
  });
  app.delete("/api/tunnel", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    setSetting(db, "tunnel_mode", "");
    return { available: !!o.tunnel, ...(o.tunnel?.stop() ?? {}), hasToken: !!getSetting(db, "cf_token") };
  });
  app.delete("/api/tunnel/token", async (req, reply) => { if (!adminOnly(req, reply)) return reply; setSetting(db, "cf_token", ""); return { ok: true }; });

  // --- Own domain: with a Cloudflare API token, creates the tunnel + DNS record for the hostname and runs it. The API token is never stored.
  app.get("/api/domain", async (req, reply) => adminOnly(req, reply) ? { hostname: getSetting(db, "public_domain") ?? "" } : reply);
  app.post<{ Body: { hostname?: unknown; apiToken?: unknown } }>("/api/domain", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!o.tunnel) return reply.code(400).send({ error: "Tunnels are not available on this server." });
    const hostname = typeof req.body?.hostname === "string" ? req.body.hostname.trim().toLowerCase() : "";
    const apiToken = req.body?.apiToken;
    if (!validHostname(hostname)) return reply.code(400).send({ error: "Enter a hostname like media.example.com" });
    if (typeof apiToken !== "string" || !/^[\w-]{20,}$/.test(apiToken.trim())) return reply.code(400).send({ error: "Paste a Cloudflare API token (Account: Cloudflare Tunnel edit, Zone: DNS edit)." });
    try {
      const { token } = await setupDomain(o.cfFetch ?? fetch, apiToken.trim(), hostname, o.port ?? 8080);
      setSetting(db, "cf_token", token); setSetting(db, "public_domain", hostname); setSetting(db, "tunnel_mode", "token");
      o.tunnel.start("token", token);
      return { hostname };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });
  app.delete("/api/domain", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    setSetting(db, "public_domain", ""); setSetting(db, "tunnel_mode", ""); setSetting(db, "cf_token", "");
    o.tunnel?.stop();
    return { hostname: "" }; // ponytail: the tunnel and DNS record stay in your Cloudflare account; delete them there if unwanted
  });

  // --- Tailscale: private access for your own devices. Sign in with a link (no key) or an auth key, which is used once and not kept.
  app.get("/api/tailscale", async (req, reply) => adminOnly(req, reply) ? (o.tailscale ? await o.tailscale.status() : { available: false, state: "off", loginUrl: "", name: "", ips: [], url: "", error: "" }) : reply);
  app.post<{ Body: { authKey?: unknown } }>("/api/tailscale", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!o.tailscale) return reply.code(400).send({ error: "Tailscale is not available on this server." });
    const k = req.body?.authKey;
    if (k !== undefined && k !== "" && !(typeof k === "string" && /^tskey-[\w-]{10,}$/.test(k.trim()))) return reply.code(400).send({ error: "that does not look like a Tailscale auth key (tskey-...)" });
    setSetting(db, "tailscale_on", "1");
    await o.tailscale.connect(typeof k === "string" && k.trim() ? k.trim() : undefined);
    return o.tailscale.status();
  });
  app.delete("/api/tailscale", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    setSetting(db, "tailscale_on", "");
    await o.tailscale?.disconnect();
    return o.tailscale ? o.tailscale.status() : reply.code(400).send({ error: "Tailscale is not available on this server." });
  });

  // --- scrobbling (ListenBrainz) ----------------------------------------------
  // The token is a secret: it is stored server-side and never returned by any route.
  const submitListen = o.listenBrainz ?? (async (token: string, body: unknown) => {
    const res = await fetch("https://api.listenbrainz.org/1/submit-listens", { method: "POST", headers: { authorization: `Token ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`ListenBrainz ${res.status}`);
  });
  app.get("/api/scrobble", async () => ({ listenbrainz: !!getSetting(db, "scrobble_lb_token") }));
  app.put<{ Body: { listenbrainzToken?: string | null } }>("/api/scrobble", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const t = req.body?.listenbrainzToken;
    if (t === null) setSetting(db, "scrobble_lb_token", "");
    else if (validToken(t)) setSetting(db, "scrobble_lb_token", t.trim());
    else return reply.code(400).send({ error: "that does not look like a ListenBrainz token" });
    return { listenbrainz: !!getSetting(db, "scrobble_lb_token") };
  });
  app.post<{ Body: { id?: number; startedAt?: number; playedSec?: number } }>("/api/scrobble", async (req, reply) => {
    const token = getSetting(db, "scrobble_lb_token");
    if (!token) return { submitted: false };
    const { id, startedAt, playedSec } = req.body ?? {};
    const row = Number.isInteger(id) ? (db.prepare("SELECT title, artist, album, duration FROM media WHERE id = ? AND kind = 'audio' AND missing = 0").get(id as number) as { title: string; artist: string | null; album: string | null; duration: number | null } | undefined) : undefined;
    if (!row || !row.artist || !row.duration) return reply.code(400).send({ error: "unknown track, or it has no artist tag" });
    if (typeof playedSec !== "number" || !shouldScrobble(playedSec, row.duration)) return { submitted: false };
    const at = typeof startedAt === "number" && startedAt > 1e9 && startedAt < Date.now() + 60_000 ? startedAt / 1000 : Date.now() / 1000 - playedSec;
    try { await submitListen(token, listenBrainzBody({ artist: row.artist, title: row.title, album: row.album, durationSec: row.duration }, at)); }
    catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
    return { submitted: true };
  });
  // --- manual TMDB match (Edit Mode) ---------------------------------------
  app.get<{ Querystring: { q?: string; type?: string; year?: string } }>("/api/tmdb/search", async (req, reply) => {
    if (!tmdb()) return reply.code(400).send({ error: "No TMDB key. Add one in Settings, API keys." });
    const q = (req.query.q ?? "").trim();
    if (!q) return reply.code(400).send({ error: "q required" });
    try { return (await tmdb()!.search(req.query.type === "tv", q, Number(req.query.year) || null)).slice(0, 10); }
    catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });
  app.put<{ Params: { id: string }; Body: { tmdbId?: number | null } }>("/api/media/:id/match", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const tmdbId = req.body?.tmdbId ?? null;
    if (tmdbId !== null && (!Number.isInteger(tmdbId) || tmdbId <= 0)) return reply.code(400).send({ error: "bad tmdbId" });
    if (tmdbId !== null && !tmdb()) return reply.code(400).send({ error: "No TMDB key. Add one in Settings, API keys." });
    try {
      const n = await matchManually(db, tmdb() as TmdbFetcher, Number(req.params.id), tmdbId);
      return n === undefined ? reply.code(404).send() : { updated: n };
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });

  // Edits survive rescans and TMDB refreshes (stored apart, re-applied). `null` clears a field. Merge/split change which movie/show group a file belongs to.
  app.get<{ Params: { id: string } }>("/api/media/:id/edits", async (req, reply) => adminOnly(req, reply) ? getEdit(db, Number(req.params.id)) : reply);
  app.put<{ Params: { id: string } }>("/api/media/:id/edits", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const e = parseEdit(req.body);
    if (typeof e === "string") return reply.code(400).send({ error: e });
    return setEdit(db, Number(req.params.id), e) ? getEdit(db, Number(req.params.id)) : reply.code(404).send();
  });
  app.post<{ Params: { id: string }; Body: { into?: number } }>("/api/media/:id/merge", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return mergeInto(db, Number(req.params.id), Number(req.body?.into)) ? { ok: true } : reply.code(404).send();
  });
  app.post<{ Params: { id: string } }>("/api/media/:id/split", async (req, reply) => adminOnly(req, reply) ? (split(db, Number(req.params.id)) ? { ok: true } : reply.code(404).send()) : reply);

  // Offer to rename the files of a matched movie/show after TMDB (always the admin's explicit choice; `apply` false only previews).
  app.post<{ Params: { id: string }; Body: { tmdbId?: number; tv?: boolean; apply?: boolean } }>("/api/media/:id/rename", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const tmdbId = req.body?.tmdbId;
    if (!Number.isInteger(tmdbId) || (tmdbId as number) <= 0) return reply.code(400).send({ error: "bad tmdbId" });
    if (!tmdb()) return reply.code(400).send({ error: "No TMDB key. Add one in Settings, API keys." });
    const id = Number(req.params.id);
    const row = db.prepare("SELECT season FROM media WHERE id = ?").get(id) as { season: number | null } | undefined;
    if (!row) return reply.code(404).send();
    let det;
    try { det = await tmdb()!.details(row.season != null, tmdbId as number); } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
    const year = Number((det.release_date ?? det.first_air_date ?? "").slice(0, 4)) || null;
    const steps = renamePreview(db, id, det.title ?? det.name ?? "", year) ?? [];
    return req.body?.apply === true ? applyRename(db, steps) : { steps: steps.map((s) => ({ id: s.id, from: s.from, to: s.to, problem: s.problem })) };
  });

  // --- books (epub, pdf) --------------------------------------------------
  // Book files are fetched by <iframe>/<img>, which cannot send a bearer token, so the book's own URL prefix carries a signed token
  // (ids are offset so a media stream signature never validates a book). Kids profiles get no books (hook above).
  const BOOK_SIGN = 1_000_000_000;
  const bookBase = (id: number) => { const { exp, sig } = auth.signStream(BOOK_SIGN + id, 6 * 3600); return `/api/bookfile/${id}/${exp}/${sig}/`; };
  const BOOK_TYPES: Record<string, string> = {
    xhtml: "application/xhtml+xml; charset=utf-8", html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
    svg: "image/svg+xml", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
    woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", pdf: "application/pdf",
    mp3: "audio/mpeg", aac: "audio/aac", m4a: "audio/mp4", wav: "audio/wav", oga: "audio/ogg", ogg: "audio/ogg", opus: "audio/ogg", weba: "audio/webm",
    mp4: "video/mp4", m4v: "video/mp4", ogv: "video/ogg", webm: "video/webm",
  };
  const bookPolicy = "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; sandbox allow-same-origin";
  const encPath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
  app.get<{ Querystring: { cat?: string } }>("/api/books", async (req) => listBooks(db, req.principal!.profile, num(req.query.cat)).map((b) => ({
    id: b.id, title: b.title, author: b.author, format: b.format, pct: b.pct ?? 0, cover: b.cover ? bookBase(b.id) + encPath(b.cover) : null })));
  app.get<{ Params: { id: string } }>("/api/books/:id", async (req, reply) => {
    const b = getBook(db, req.principal!.profile, Number(req.params.id));
    if (!b || !(await present(b.path))) return reply.code(404).send();
    const base = bookBase(b.id), out = { id: b.id, title: b.title, author: b.author, format: b.format, loc: b.loc, pct: b.pct ?? 0, base, spine: [] as string[], toc: [] as { title: string; href: string }[] };
    if (b.format === "pdf") return { ...out, file: base + "book.pdf" };
    let z;
    try { z = openZip(b.path); } catch { return reply.code(422).send({ error: "this epub cannot be read" }); }
    try { const i = epubInfo(z); out.spine = i.spine; out.toc = i.toc; } catch { return reply.code(422).send({ error: "this epub cannot be read" }); } finally { z.close(); }
    return out;
  });
  app.put<{ Params: { id: string }; Body: { loc?: unknown; pct?: unknown } }>("/api/books/:id/progress", async (req, reply) => {
    const { loc, pct } = req.body ?? {};
    if (typeof loc !== "string" || typeof pct !== "number" || !Number.isFinite(pct)) return reply.code(400).send({ error: "loc and pct required" });
    return saveBookProgress(db, req.principal!.profile, Number(req.params.id), loc, pct) ? { ok: true } : reply.code(404).send();
  });
  const serveBook = async (req: FastifyRequest<{ Params: { id: string; exp: string; sig: string; "*": string } }>, reply: FastifyReply) => {
    const id = Number(req.params.id);
    if (!auth.verifyStream(BOOK_SIGN + id, Number(req.params.exp), req.params.sig)) return reply.code(401).send({ error: "unauthorized" });
    const row = db.prepare("SELECT path, format FROM books WHERE id = ? AND missing = 0").get(id) as { path: string; format: string } | undefined;
    if (!row || !(await present(row.path))) return reply.code(404).send();
    if (row.format === "pdf") return sendAssetFile(req.method, reply, row.path, "application/pdf", "private, max-age=3600");
    const name = req.params["*"];
    if (name.split("/").some(part => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) return reply.code(404).send();
    let z;
    try { z = openZip(row.path); } catch { return reply.code(422).send(); }
    let data: Buffer | undefined;
    try { data = z.read(name); } catch { return reply.code(422).send(); } finally { z.close(); }
    if (!data) return reply.code(404).send();
    // Book markup is untrusted: no scripts or outside requests, only the book's own files.
    return reply.type(BOOK_TYPES[extname(name).slice(1).toLowerCase()] ?? "application/octet-stream")
      .header("cache-control", "private, max-age=3600").header("content-security-policy", bookPolicy)
      .header("content-length", data.length).send(req.method === "HEAD" ? undefined : data);
  };
  app.head("/api/bookfile/:id/:exp/:sig/*", serveBook);
  app.get("/api/bookfile/:id/:exp/:sig/*", serveBook);
  // --- photos: albums are folders, newest first; thumbnails are made on first request and cached. Images load through signed URLs (<img> cannot send a token).
  const PHOTO_SIGN = 2_000_000_000;
  mkdirSync(join(o.dataDir, "photothumbs"), { recursive: true });
  const photoUrl = (id: number, size: "thumb" | "full") => { const { exp, sig } = auth.signStream(PHOTO_SIGN + id, 2 * 3600); return `/api/photofile/${id}/${exp}/${sig}/${size}`; };
  app.get<{ Querystring: { cat?: string } }>("/api/photos/albums", async (req) => listPhotoAlbums(db, req.principal!.profile, num(req.query.cat)).map((a) => ({ ...a, cover: photoUrl(a.cover, "thumb") })));
  app.get<{ Querystring: { album?: string; cat?: string } }>("/api/photos", async (req) => listPhotos(db, req.principal!.profile, req.query.album, num(req.query.cat)).map((p) => ({
    id: p.id, title: p.title, album: p.album, taken: p.taken, lat: p.lat, lon: p.lon, thumb: photoUrl(p.id, "thumb"), full: photoUrl(p.id, "full") })));
  const servePhoto = async (req: FastifyRequest<{ Params: { id: string; exp: string; sig: string; size: string } }>, reply: FastifyReply) => {
    const id = Number(req.params.id);
    if (!auth.verifyStream(PHOTO_SIGN + id, Number(req.params.exp), req.params.sig)) return reply.code(401).send({ error: "unauthorized" });
    const path = photoPath(db, id);
    if (!path) return reply.code(404).send();
    const source = await stat(path).catch(() => undefined);
    if (!source?.isFile()) return reply.code(404).send();
    const cache = "private, max-age=3600";
    const type = IMG_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
    if (req.params.size !== "thumb") return sendAssetFile(req.method, reply, path, type, cache);
    const thumb = join(o.dataDir, "photothumbs", `${id}-${Math.round(source.mtimeMs)}.jpg`);
    if (!existsSync(thumb)) {
      const pending = join(dirname(thumb), randomUUID() + ".jpg");
      try {
        await run(ffmpeg, ["-v", "error", "-nostdin", "-y", ...demuxer(path), "-i", path, "-vf", "scale='min(480,iw)':-2", "-frames:v", "1", "-q:v", "5", pending], { timeout: 30_000 });
        await fsp.rename(pending, thumb);
      } catch {
        // An overlapping request may already have published the thumbnail.
        if (!existsSync(thumb)) return sendAssetFile(req.method, reply, path, type, cache);
      } finally {
        await fsp.rm(pending, { force: true }).catch(() => {});
      }
    }
    return sendAssetFile(req.method, reply, thumb, "image/jpeg", cache);
  };
  app.head("/api/photofile/:id/:exp/:sig/:size", servePhoto);
  app.get("/api/photofile/:id/:exp/:sig/:size", servePhoto);
  // --- retro games: the browser runs the emulator (EmulatorJS cores, installed by the user); the server holds ROMs and one save state per profile and game.
  const GAME_SIGN = 4_000_000_000;
  const gameOut = (g: { id: number; title: string; ext: string; has_state: number }) => {
    const { exp, sig } = auth.signStream(GAME_SIGN + g.id, 6 * 3600);
    return { id: g.id, title: g.title, system: SYSTEMS[g.ext].name, core: SYSTEMS[g.ext].core, hasState: !!g.has_state, rom: `/api/gamefile/${g.id}/${exp}/${sig}${g.ext}` };
  };
  app.get<{ Querystring: { cat?: string } }>("/api/games", async (req) => listGames(db, req.principal!.profile, num(req.query.cat)).map(gameOut));
  app.get<{ Params: { id: string } }>("/api/games/:id", async (req, reply) => {
    const g = getGame(db, req.principal!.profile, Number(req.params.id));
    return g && (await present(g.path)) ? gameOut(g) : reply.code(404).send();
  });
  app.get<{ Params: { id: string } }>("/api/games/:id/state", async (req, reply) => {
    const s = loadState(db, req.principal!.profile, Number(req.params.id));
    return s ? { data: Buffer.from(s).toString("base64") } : reply.code(404).send();
  });
  app.put<{ Params: { id: string }; Body: { data?: unknown } }>("/api/games/:id/state", { bodyLimit: 48 << 20 }, async (req, reply) => {
    const data = req.body?.data;
    if (typeof data !== "string" || !data) return reply.code(400).send({ error: "data (base64) required" });
    const buf = Buffer.from(data, "base64");
    if (!buf.length || buf.length > MAX_STATE) return reply.code(400).send({ error: "state is empty or too large" });
    return saveState(db, req.principal!.profile, Number(req.params.id), buf) ? { ok: true } : reply.code(404).send();
  });
  // The ROM name ends in the file extension because the emulator picks the system from it. The signature covers the id only.
  const serveRom = async (req: FastifyRequest<{ Params: { id: string; exp: string; sig: string } }>, reply: FastifyReply) => {
    const m = /^([\w-]+)(\.[a-z0-9]+)$/.exec(req.params.sig);
    const id = Number(req.params.id);
    if (!m || !(m[2] in SYSTEMS) || !auth.verifyStream(GAME_SIGN + id, Number(req.params.exp), m[1])) return reply.code(401).send({ error: "unauthorized" });
    const row = db.prepare("SELECT path FROM games WHERE id = ? AND missing = 0").get(id) as { path: string } | undefined;
    if (!row || !(await present(row.path))) return reply.code(404).send();
    return sendAssetFile(req.method, reply, row.path, "application/octet-stream", "private, max-age=3600");
  };
  app.head("/api/gamefile/:id/:exp/:sig", serveRom);
  app.get("/api/gamefile/:id/:exp/:sig", serveRom);
  // Music videos and home videos (libraries of that category type); played through the normal playback routes.
  app.get<{ Params: { kind: string }; Querystring: { cat?: string } }>("/api/videos/:kind", async (req, reply) => {
    const kind = req.params.kind === "music" ? "musicvideos" : req.params.kind === "home" ? "homevideos" : undefined;
    return kind ? sideVideos(db, kind, req.principal!.profile, num(req.query.cat)) : reply.code(404).send();
  });
  // --- comics (.cbz): pages are read from the zip one at a time through a signed URL; the position is saved per profile.
  const COMIC_SIGN = 3_000_000_000;
  const comicBase = (id: number) => { const { exp, sig } = auth.signStream(COMIC_SIGN + id, 6 * 3600); return `/api/comicfile/${id}/${exp}/${sig}/`; };
  app.get<{ Querystring: { cat?: string } }>("/api/comics", async (req) => listComics(db, req.principal!.profile, num(req.query.cat)).map((c) => ({
    id: c.id, title: c.title, pages: c.pages, page: c.page ?? 0, cover: c.pages ? comicBase(c.id) + "0" : null })));
  app.get<{ Params: { id: string } }>("/api/comics/:id", async (req, reply) => {
    const c = getComic(db, req.principal!.profile, Number(req.params.id));
    if (!c || !(await present(c.path))) return reply.code(404).send();
    if (!c.pages) return reply.code(422).send({ error: "this comic has no readable pages" });
    return { id: c.id, title: c.title, pages: c.pages, page: Math.min(c.page ?? 0, c.pages - 1), base: comicBase(c.id) };
  });
  app.put<{ Params: { id: string }; Body: { page?: unknown } }>("/api/comics/:id/progress", async (req, reply) => {
    const page = req.body?.page;
    if (typeof page !== "number" || !Number.isFinite(page)) return reply.code(400).send({ error: "page required" });
    return saveComicProgress(db, req.principal!.profile, Number(req.params.id), page) ? { ok: true } : reply.code(404).send();
  });
  app.get<{ Params: { id: string; exp: string; sig: string; page: string } }>("/api/comicfile/:id/:exp/:sig/:page", async (req, reply) => {
    const id = Number(req.params.id);
    if (!auth.verifyStream(COMIC_SIGN + id, Number(req.params.exp), req.params.sig)) return reply.code(401).send({ error: "unauthorized" });
    const row = db.prepare("SELECT path FROM comics WHERE id = ? AND missing = 0").get(id) as { path: string } | undefined;
    if (!row || !(await present(row.path))) return reply.code(404).send();
    let z;
    try { z = openZip(row.path); } catch { return reply.code(422).send(); }
    let data: Buffer | undefined, name = "";
    try { name = comicPages(z.names)[Number(req.params.page)] ?? ""; data = name ? z.read(name) : undefined; } catch { return reply.code(422).send(); } finally { z.close(); }
    if (!data) return reply.code(404).send();
    return reply.type(IMG_TYPES[extname(name).toLowerCase()] ?? "image/jpeg").header("x-content-type-options", "nosniff").header("cache-control", "private, max-age=3600").send(data);
  });
  // --- categories + libraries (admin): several folders under the media root, each filed under a category -------------------
  app.get("/api/categories", async () => listCategories(db));
  app.post<{ Body: { name?: unknown; type?: unknown } }>("/api/categories", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const c = addCategory(db, req.body?.name, req.body?.type);
    return typeof c === "string" ? reply.code(400).send({ error: c }) : c;
  });
  app.delete<{ Params: { id: string } }>("/api/categories/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return deleteCategory(db, Number(req.params.id)) ? { ok: true } : reply.code(404).send();
  });
  // --- remote shares: mounted read-only under the mounts dir, then used like any folder -------------------------------------
  const roots = [o.mediaRoot, ...(o.mounts ? [o.mounts.dir] : [])];
  const remoteOut = (r: { id: number; name: string; type: string; path: string }) => ({ ...r, ...o.mounts!.status(r.id), mountPath: o.mounts!.mountPoint(r.id) });
  app.get("/api/remotes", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return { available: !!o.mounts, types: REMOTE_TYPES, remotes: o.mounts ? listRemotes(db).map(remoteOut) : [] };
  });
  app.post<{ Body: Record<string, unknown> }>("/api/remotes", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!o.mounts) return reply.code(501).send({ error: "remote shares need rclone and FUSE (see docs/external-libraries.md)" });
    const p = parseRemote(req.body ?? {});
    if (typeof p === "string") return reply.code(400).send({ error: p });
    const r = addRemote(db, o.dataDir, p);
    if (typeof r === "string") return reply.code(400).send({ error: r });
    try { await o.mounts.mount(r); }
    catch (e) { deleteRemote(db, r.id); return reply.code(400).send({ error: `could not connect: ${(e as Error).message}` }); }
    const lib = req.body?.categoryId !== undefined || req.body?.library ? addLibrary(db, roots, { name: r.name, path: o.mounts.mountPoint(r.id), categoryId: req.body?.categoryId }) : undefined;
    return { ...remoteOut(r), library: typeof lib === "string" ? undefined : lib, libraryError: typeof lib === "string" ? lib : undefined };
  });
  app.post<{ Params: { id: string } }>("/api/remotes/:id/retry", async (req, reply) => {
    if (!adminOnly(req, reply) || !o.mounts) return reply;
    const r = listRemotes(db).find((x) => x.id === Number(req.params.id));
    if (!r) return reply.code(404).send();
    try { await o.mounts.mount(r); } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
    return remoteOut(r);
  });
  app.delete<{ Params: { id: string } }>("/api/remotes/:id", async (req, reply) => {
    if (!adminOnly(req, reply) || !o.mounts) return reply;
    const id = Number(req.params.id);
    if (!listRemotes(db).some((x) => x.id === id)) return reply.code(404).send();
    for (const l of listLibraries(db)) if (l.path === o.mounts.mountPoint(id) || l.path.startsWith(o.mounts.mountPoint(id) + "/")) deleteLibrary(db, l.id);
    await o.mounts.unmount(id);
    deleteRemote(db, id);
    return { ok: true };
  });
  app.get("/api/libraries", async (req, reply) => (adminOnly(req, reply) ? listLibraries(db) : reply));
  app.get<{ Querystring: { path?: string } }>("/api/libraries/browse", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return (await browse(roots, req.query.path)) ?? reply.code(400).send({ error: "path must be inside the media root" });
  });
  app.post<{ Body: { name?: unknown; path?: unknown; categoryId?: unknown } }>("/api/libraries", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!(await insideRootAsync(roots, req.body?.path))) return reply.code(400).send({ error: "path must be an existing folder inside the media root" }); // the slow part, off the event loop
    const l = addLibrary(db, roots, req.body ?? {});
    return typeof l === "string" ? reply.code(400).send({ error: l }) : l;
  });
  app.patch<{ Params: { id: string }; Body: { categoryId?: unknown; name?: unknown; ownerProfile?: unknown } }>("/api/libraries/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const id = Number(req.params.id), b = (req.body ?? {}) as Record<string, unknown>;
    if (b.name !== undefined && !renameLibrary(db, id, b.name)) return reply.code(404).send();
    if ("categoryId" in b && !setLibraryCategory(db, id, b.categoryId)) return reply.code(404).send();
    if ("ownerProfile" in b && !setLibraryOwner(db, id, b.ownerProfile)) return reply.code(404).send();
    return { ok: true };
  });
  // Admin only: delete a video or song from disk (its subtitle/artwork files too) and from the library. Never touches anything outside the media roots.
  app.delete<{ Params: { id: string } }>("/api/media/:id", async (req, reply) => {
    if (req.principal?.kind !== "admin") return reply.code(403).send({ error: "admin only" });
    const id = Number(req.params.id);
    const row = db.prepare("SELECT path FROM media WHERE id = ?").get(id) as { path: string } | undefined;
    if (!row) return reply.code(404).send({ error: "not found" });
    const dir = dirname(row.path), stem = sidecarStem(row.path);
    if (existsSync(row.path)) {
      if (!(await insideRootAsync(roots, row.path))) return reply.code(400).send({ error: "file is outside the media folders" });
      try { rmSync(row.path); } catch (e) { return reply.code(409).send({ error: "could not delete the file: " + (e as Error).message }); } // read-only share: leave the library entry alone
      const isMedia = db.prepare("SELECT 1 FROM media WHERE path = ?");
      for (const f of readdirSync(dir)) if (f.startsWith(stem + ".") && !isMedia.get(join(dir, f))) { try { rmSync(join(dir, f)); } catch { /* a sidecar that will not go is not fatal */ } }
    }
    db.prepare("DELETE FROM media WHERE id = ?").run(id);
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>("/api/libraries/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return deleteLibrary(db, Number(req.params.id)) ? { ok: true } : reply.code(404).send();
  });
  app.post("/api/scan", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    let r;
    const lastId = (db.prepare("SELECT coalesce(max(id), 0) m FROM media").get() as { m: number }).m;
    try { r = await scanAsync(db, o.mediaRoot); }
    catch (e) { return reply.code(503).send({ error: (e as Error).message }); }
    const added = db.prepare("SELECT id, title, kind FROM media WHERE id > ? AND missing = 0 ORDER BY id LIMIT 50").all(lastId) as { id: number; title: string; kind: string }[];
    if (added.length) hook("item.added", { items: added }); // ponytail: only the manual scan reports new items; the first 50 are listed
    return { added: added.length, scanned: r.scanned, books: r.books, photos: r.photos, comics: r.comics, games: r.games, offline: r.offline, probed: await probeFiles(db) };
  });

  // Admin only: compare episodes of each season and mark the shared intro/credits (chapter and hand-set markers are kept). Slow on big libraries.
  app.post("/api/library/detect-markers", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return detectMarkers(db, ffmpeg);
  });

  // Admin only: webhooks. The secret is shown once (when created) and signs every delivery in X-HMP-Signature.
  app.get("/api/webhooks", async (req, reply) => adminOnly(req, reply) ? listWebhooks(db) : reply);
  app.post<{ Body: { url?: unknown; events?: unknown } }>("/api/webhooks", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const r = addWebhook(db, req.body?.url, req.body?.events);
    return typeof r === "string" ? reply.code(400).send({ error: r }) : r;
  });
  app.delete<{ Params: { id: string } }>("/api/webhooks/:id", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    return deleteWebhook(db, Number(req.params.id)) ? { ok: true } : reply.code(404).send();
  });

  // Admin only: CD ripping on the server host. GET reads the disc and looks it up on MusicBrainz; POST rips all tracks in the background.
  app.get("/api/rip/disc", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!o.rip) return reply.code(400).send({ error: "CD ripping is off: set RIP_DIR (and RIP_DEVICE) on the server" });
    try { return { ...(await readDisc(o.rip.device)), status: ripStatus }; }
    catch (e) { return reply.code(422).send({ error: (e as Error).message }); }
  });
  app.post("/api/rip", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!o.rip) return reply.code(400).send({ error: "CD ripping is off: set RIP_DIR (and RIP_DEVICE) on the server" });
    if (ripStatus.running) return reply.code(409).send({ error: "a rip is already running" });
    let disc;
    try { disc = await readDisc(o.rip.device); } catch (e) { return reply.code(422).send({ error: (e as Error).message }); }
    mkdirSync(o.rip.dir, { recursive: true });
    ripDisc(o.rip.device, o.rip.dir, disc, tmpdir(), ffmpeg).catch(() => {}); // error is kept in ripStatus
    return reply.code(202).send({ tracks: disc.toc.offsets.length, status: ripStatus });
  });

  app.post("/api/metadata/refresh", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    if (!tmdb()) return reply.code(400).send({ error: "No TMDB key. Add one in Settings, API keys." });
    try { return await refreshMetadata(db, tmdb()!); }
    catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });

  const layout = JSON.parse(readFileSync(new URL("../../web/shared/home.json", import.meta.url), "utf8"));
  app.get("/api/home", async (req) => ({ layout, ...home(db, o.mediaRoot, req.principal!.profile), continueExtras: continueExtras(db, req.principal!.profile) }));
  app.delete<{ Params: { type: string; id: string } }>("/api/continue/:type/:id", async (req, reply) => dismissExtra(db, req.principal!.profile, req.params.type, Number(req.params.id)) ? { ok: true } : reply.code(404).send());
  app.get("/api/continue", async (req) => continueWatching(db, 20, req.principal!.profile));
  app.get("/api/history", async (req) => historyItems(db, 100, req.principal!.profile));
  // Clearing history removes watch progress (resume positions and watched flags) for one item or all of them.
  app.delete("/api/history", async (req) => ({ removed: Number(db.prepare("DELETE FROM progress WHERE profile_id = ?").run(req.principal!.profile).changes) }));
  app.delete<{ Params: { id: string } }>("/api/history/:id", async (req) => ({ removed: Number(db.prepare("DELETE FROM progress WHERE profile_id = ? AND media_id = ?").run(req.principal!.profile, Number(req.params.id)).changes) }));
  // --- language preferences (audio/subtitle policy) ------------------------
  // Per profile: a profile's own value wins, then the server-wide one saved before profiles had their own.
  const loadPrefs = (profile = 1): LangPrefs => {
    const g = (k: string) => getSetting(db, `pref_${profile}_${k}`) ?? getSetting(db, "pref_" + k);
    const raw: Record<string, string> = {};
    for (const k of ["audioMode", "audioLang", "subMode", "subLang", "subLearned"]) { const v = g(k); if (v !== undefined) raw[k] = v; }
    const p = parsePrefsUpdate(raw);
    return { ...DEFAULT_PREFS, ...(typeof p === "string" ? {} : p) }; // ponytail: a corrupt value drops all stored prefs; defaults apply
  };
  app.get("/api/settings", async (req) => loadPrefs(req.principal!.profile));
  app.put("/api/settings", async (req, reply) => {
    const u = parsePrefsUpdate(req.body);
    if (typeof u === "string") return reply.code(400).send({ error: u });
    const pid = req.principal!.profile;
    db.exec("BEGIN");
    try {
      for (const [k, v] of Object.entries(u)) setSetting(db, `pref_${pid}_${k}`, v);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return loadPrefs(pid);
  });

  app.get("/api/watchlist", async (req) => watchlistItems(db, req.principal!.profile));
  app.put<{ Params: { id: string } }>("/api/watchlist/:id", async (req, reply) => setWatchlist(db, Number(req.params.id), true, Date.now(), req.principal!.profile) ? { ok: true } : reply.code(404).send());
  app.delete<{ Params: { id: string } }>("/api/watchlist/:id", async (req, reply) => setWatchlist(db, Number(req.params.id), false, Date.now(), req.principal!.profile) ? { ok: true } : reply.code(404).send());

  app.get<{ Querystring: Record<string, string> }>("/api/movies", async (req) => {
    const q = req.query;
    const mq: MovieQuery = {
      genre: q.genre, decade: num(q.decade), minRating: num(q.minRating), language: q.language, certification: q.certification, studio: q.studio,
      resolution: q.resolution ? q.resolution.split(",") : undefined,
      watched: ["watched", "unwatched"].includes(q.watched) ? (q.watched as "watched" | "unwatched") : undefined,
      sort: ["shuffle", "popular", "quality", "newest", "oldest", "az"].includes(q.sort) ? (q.sort as MovieQuery["sort"]) : undefined,
      group: ["genre", "collection", "decade", "rating"].includes(q.group) ? (q.group as MovieQuery["group"]) : undefined,
      seed: num(q.seed), cat: num(q.cat),
    };
    return listMovies(db, mq, req.principal!.profile);
  });
  app.get("/api/movies/facets", async (req) => movieFacets(db, req.principal!.profile));
  app.get<{ Querystring: { cat?: string } }>("/api/shows", async (req) => listShows(db, req.principal!.profile, num(req.query.cat)));
  db.exec("CREATE TABLE IF NOT EXISTS person_bio (name TEXT PRIMARY KEY, bio TEXT NOT NULL, born TEXT, place TEXT)");
  // A cast/crew member: short bio (TMDB, cached) and what of theirs is in this library.
  app.get<{ Querystring: { name?: string; id?: string } }>("/api/people", async (req, reply) => {
    const name = (req.query.name ?? "").trim();
    if (!name || name.length > 120) return reply.code(400).send({ error: "name required" });
    let bio = db.prepare("SELECT bio, born, place FROM person_bio WHERE name = ?").get(name) as { bio: string; born: string | null; place: string | null } | undefined;
    const f = tmdb();
    if (!bio && f?.person) {
      try {
        const p = await f.person(name, num(req.query.id));
        if (p) { db.prepare("INSERT OR REPLACE INTO person_bio (name, bio, born, place) VALUES (?, ?, ?, ?)").run(name, p.bio, p.born ?? null, p.place ?? null); bio = { bio: p.bio, born: p.born ?? null, place: p.place ?? null }; }
      } catch { /* offline: library list still works */ }
    }
    return { name, bio: bio?.bio ?? "", born: bio?.born ?? null, place: bio?.place ?? null, ...personTitles(db, name, req.principal!.profile) };
  });
  app.get<{ Params: { key: string } }>("/api/shows/:key", async (req, reply) => showDetail(db, req.params.key, req.principal!.profile) ?? reply.code(404).send());
  // Cover art is fetched by <img>, which cannot send a bearer token, so URLs are signed like stream URLs (valid a week).
  const artUrl = (id: number) => { const { exp, sig } = auth.signStream(id, 7 * 86400); return `/api/art/${id}?exp=${exp}&sig=${sig}`; };
  app.get<{ Querystring: { cat?: string } }>("/api/music/albums", async (req) => listAlbums(db, req.principal!.profile, num(req.query.cat)).map((a) => ({ ...a, art: artUrl(a.firstId) })));
  app.get<{ Params: { key: string } }>("/api/music/albums/:key", async (req) => albumTracks(db, req.params.key, req.principal!.profile).map((t) => ({ ...t, art: artUrl(t.id) })));
  const serveArt = async (req: FastifyRequest<{ Params: { id: string }; Querystring: { exp?: string; sig?: string } }>, reply: FastifyReply) => {
    const id = Number(req.params.id), { exp, sig } = req.query;
    let row: { kind: string; path: string } | undefined;
    if (sig && auth.verifyStream(id, Number(exp), sig)) {
      row = db.prepare("SELECT kind,path FROM media WHERE id = ? AND missing = 0").get(id) as typeof row;
    } else {
      const principal = auth.authenticate(bearer(req.headers.authorization));
      if (!principal) return reply.code(401).send({ error: "unauthorized" });
      row = playbackRow(db, id, principal.profile);
    }
    const file = row && row.kind === "audio" ? await coverFor(join(o.dataDir, "art"), id, row.path, ffmpeg) : undefined;
    if (!file) return reply.code(404).send();
    const metadata = await fsp.stat(file).catch(() => undefined);
    if (!metadata?.isFile()) return reply.code(404).send();
    return reply.header("cache-control", "private, max-age=86400").header("content-length", metadata.size)
      .type("image/jpeg").send(req.method === "HEAD" ? undefined : createReadStream(file));
  };
  app.head("/api/art/:id", serveArt);
  app.get("/api/art/:id", serveArt);

  app.get<{ Querystring: { q?: string } }>("/api/search", async (req) => {
    const hits = search(String(req.query.q ?? ""), db);
    const items = itemsByIds(db, hits.map((h) => h.id), req.principal!.profile);
    const keys = new Set(items.filter((i) => i.type === "episode").map((i) => (db.prepare("SELECT show_key FROM media WHERE id = ?").get(i.id) as { show_key: string }).show_key));
    return { items: items.filter((i) => i.type !== "episode"), shows: listShows(db, req.principal!.profile).filter((s) => keys.has(s.key as string)) };
  });

  app.get<{ Params: { id: string } }>("/api/media/:id", async (req, reply) => details(db, Number(req.params.id), req.principal!.profile) ?? reply.code(404).send());
  app.get<{ Params: { id: string } }>("/api/media/:id/next", async (req, reply) => {
    const id = Number(req.params.id), profile = req.principal!.profile;
    if (visibleMediaPath(db, id, profile) === undefined) return reply.code(404).send();
    const next = nextFor(id, db);
    return (next && itemsByIds(db, [next.id], profile)[0]) ?? reply.code(404).send();
  });

  app.put<{ Params: { id: string }; Body: { pos?: number; duration?: number } }>("/api/media/:id/progress", async (req, reply) => {
    const c = cleanProgress(req.body?.pos, req.body?.duration);
    if (!c) return reply.code(400).send({ error: "expected {pos, duration} in seconds" });
    const id = Number(req.params.id), principal = req.principal!;
    if (!saveProgress(db, id, c.pos, c.duration, Date.now(), principal.profile)) return reply.code(404).send();
    playing.beat(principal.kind === "device" ? `d${principal.id}` : "admin", id);
    return { ok: true };
  });
  app.post<{ Params: { id: string }; Body: { watched?: boolean } }>("/api/media/:id/watched", async (req, reply) =>
    setWatched(db, Number(req.params.id), req.body?.watched !== false, Date.now(), req.principal!.profile) ? { ok: true } : reply.code(404).send());

  app.get<{ Params: { id: string } }>("/api/media/:id/markers", async (req, reply) => {
    const id = Number(req.params.id);
    if (visibleMediaPath(db, id, req.principal!.profile) === undefined) return reply.code(404).send();
    return db.prepare("SELECT kind, start, end FROM markers WHERE media_id = ? ORDER BY start").all(id);
  });
  // Embedded chapters (audiobooks, long videos), read from the file on demand; empty when ffprobe is missing or there are none.
  app.get<{ Params: { id: string } }>("/api/media/:id/chapters", async (req, reply) => {
    const path = visibleMediaPath(db, Number(req.params.id), req.principal!.profile);
    if (path === undefined) return reply.code(404).send();
    try {
      const { stdout } = await run("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_chapters", path], { timeout: 15_000, maxBuffer: 4 << 20 });
      return parseFfprobeChapters(stdout);
    } catch { return []; }
  });
  // Lyrics: a `.lrc` (or `.txt`) next to the file wins, else the embedded lyrics tag. Synced when the text has time stamps.
  app.get<{ Params: { id: string } }>("/api/media/:id/lyrics", async (req, reply) => {
    const r = playbackRow(db, Number(req.params.id), req.principal!.profile);
    if (!r) return reply.code(404).send();
    const stem = r.path.slice(0, r.path.length - extname(r.path).length);
    for (const ext of [".lrc", ".LRC", ".txt"]) {
      try { const st = await stat(stem + ext); if (st.isFile() && st.size < 1 << 20) return parseLrc(await within(fsp.readFile(stem + ext, "utf8"))); } catch { /* not there */ }
    }
    try {
      const { stdout } = await run("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_entries", "format_tags", r.path], { timeout: 15_000, maxBuffer: 4 << 20 });
      const tags = (JSON.parse(stdout).format?.tags ?? {}) as Record<string, string>;
      const k = Object.keys(tags).find((x) => /^(unsynced)?lyrics(-.*)?$/i.test(x));
      return parseLrc(k ? tags[k] : "");
    } catch { return parseLrc(""); }
  });
  app.put<{ Params: { id: string }; Body: { kind: string; start: number; end: number }[] }>("/api/media/:id/markers", async (req, reply) => {
    if (!adminOnly(req, reply)) return reply;
    const id = Number(req.params.id);
    const list = req.body;
    const ok = Array.isArray(list) && list.every((m) => m != null && (m.kind === "intro" || m.kind === "credits") && Number.isFinite(m.start) && Number.isFinite(m.end) && m.start >= 0 && m.end > m.start);
    if (!ok) return reply.code(400).send({ error: "expected [{kind: intro|credits, start, end}] with end > start" });
    if (!db.prepare("SELECT 1 FROM media WHERE id = ?").get(id)) return reply.code(404).send();
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM markers WHERE media_id = ?").run(id);
      const ins = db.prepare("INSERT OR REPLACE INTO markers (media_id, kind, start, end) VALUES (?, ?, ?, ?)");
      for (const m of list) ins.run(id, m.kind, m.start, m.end);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { ok: true };
  });

  // --- images (TMDB, cached on disk; strict whitelist so this is not an open proxy) -----------
  const SIZES = new Set(["w92", "w154", "w185", "w300", "w342", "w500", "w780", "w1280", "h632", "original"]);
  app.get<{ Params: { size: string; file: string } }>("/api/img/:size/:file", async (req, reply) => {
    const { size, file } = req.params;
    if (!SIZES.has(size) || !/^[A-Za-z0-9_-]{5,64}\.(jpg|jpeg|png)$/.test(file)) return reply.code(400).send();
    const cached = join(o.dataDir, "img", `${size}-${file}`);
    if (!existsSync(cached)) {
      const fetchImg = o.imageFetch ?? (async (u: string) => {
        const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
        return r.ok ? Buffer.from(await r.arrayBuffer()) : undefined;
      });
      let buf: Buffer | undefined;
      try { buf = await fetchImg(`https://image.tmdb.org/t/p/${size}/${file}`); } catch { /* offline */ }
      if (!buf) return reply.code(404).send();
      const tmp = `${cached}.${process.pid}.tmp`;
      writeFileSync(tmp, buf);
      renameSync(tmp, cached);
    }
    return reply.header("cache-control", "public, max-age=31536000, immutable").type(file.endsWith(".png") ? "image/png" : "image/jpeg").send(createReadStream(cached));
  });

  // --- playback ----------------------------------------------------------
  const infoOf = (r: NonNullable<ReturnType<typeof playbackRow>>): ProbeInfo => {
    const s = r.streams ? (JSON.parse(r.streams) as { audio: Track[]; subs: Track[]; hdr?: boolean }) : { audio: [], subs: [] };
    return { hdr: s.hdr, duration: r.duration ?? undefined, container: r.container ?? undefined, width: r.width ?? undefined, height: r.height ?? undefined, vcodec: r.vcodec ?? undefined, acodec: r.acodec ?? undefined, audio: s.audio, subs: s.subs, chapters: [], tags: {} };
  };

  app.post<{ Params: { id: string }; Body: { caps?: unknown; audioIndex?: number; maxHeight?: number; start?: number; cast?: boolean; castBase?: string; forceTranscode?: boolean; replace?: string; burnSub?: number } }>(
    "/api/media/:id/playback", async (req, reply) => {
      const id = Number(req.params.id);
      let row = playbackRow(db, id, req.principal!.profile);
      if (!row) return reply.code(404).send();
      if (!row.probed) { await probeOne(db, id); row = playbackRow(db, id)!; }
      if (!(await present(row.path))) return reply.code(410).send({ error: "file is not available (library offline?)" });
      const b = req.body ?? {};
      const lim = db.prepare("SELECT max_streams ms, max_height mh, hours_from hf, hours_to ht FROM profiles WHERE id = ?").get(req.principal!.profile) as { ms: number | null; mh: number | null; hf: number | null; ht: number | null } | undefined;
      if (lim && !withinHours({ hoursFrom: lim.hf, hoursTo: lim.ht }, new Date())) return reply.code(403).send({ error: `this profile can play between ${lim.hf}:00 and ${lim.ht}:00` });
      const who = req.principal!.kind === "device" ? `d${req.principal!.id}` : "admin";
      if (lim?.ms != null && playing.others(req.principal!.profile, who) >= lim.ms) return reply.code(429).send({ error: `this profile can play on ${lim.ms} ${lim.ms === 1 ? "device" : "devices"} at once` });
      if (typeof b.replace === "string") hls.stop(b.replace);
      const title = (db.prepare("SELECT title FROM media WHERE id = ?").get(id) as { title: string }).title;
      if (!playing.active().some((p) => p.key === who && p.mediaId === id)) hook("playback.start", { mediaId: id, title, profile: req.principal!.profile });
      playing.start(who, req.principal!.profile, id, title);

      const info = infoOf(row);
      const cast = b.cast === true;
      const maxHeight = capHeight(lim?.mh ?? null, cast ? Math.min(CAST_MAX_HEIGHT, num(b.maxHeight) ?? CAST_MAX_HEIGHT) : num(b.maxHeight));
      const prefs = loadPrefs(req.principal!.profile);
      const audioIndex = num(b.audioIndex) ?? pickAudio(info.audio, prefs, row.language)?.index; // explicit client choice wins over the policy
      const burnSub = info.subs.find((s) => !s.text && s.index === num(b.burnSub))?.index; // only a real bitmap track of this file
      const plan = decidePlayback(info, extname(row.path), cast ? CAST_CAPS : cleanCaps(b.caps), { audioIndex, maxHeight, forceTranscode: b.forceTranscode === true, burnSub }, row.kind === "audio");
      const duration = row.duration ?? 0;
      const start = Math.max(0, Math.min(num(b.start) ?? 0, Math.max(0, duration - 5)));

      // An https page cannot load an http LAN address (mixed content), so cast through the same https origin the page came from (host must match this request).
      const secure = typeof b.castBase === "string" && b.castBase === `https://${req.headers.host}`;
      const base = cast ? (secure ? (b.castBase as string) : lanBase()) : "";
      const { exp, sig } = auth.signStream(id);
      const subtitles = info.subs.filter((s) => s.text).map((s) => ({
        index: s.index, label: trackLabel(s), lang: s.lang ?? null, sdh: !!s.sdh, forced: !!s.forced, default: !!s.default,
        url: `${base}/api/subtitles/${id}/${s.index}.vtt?exp=${exp}&sig=${sig}`,
      }));
      const common = { gain: row.gain,
        duration, subtitles, bitmapSubtitles: info.subs.filter((s) => !s.text).map((s) => ({ index: s.index, label: trackLabel(s), lang: s.lang ?? null })),
        audio: info.audio.map((a) => ({ index: a.index, label: trackLabel(a) + (a.channels ? ` · ${a.channels === 6 ? "5.1" : a.channels === 8 ? "7.1" : a.channels === 2 ? "stereo" : `${a.channels}ch`}` : ""), lang: a.lang ?? null, default: !!a.default })),
        audioIndex: plan.mode === "hls" ? plan.audioIndex ?? null : (info.audio.find((a) => a.index === audioIndex) ?? info.audio.find((a) => a.default) ?? info.audio[0])?.index ?? null,
      };
      const heard = info.audio.find((a) => a.index === common.audioIndex);
      const subtitleIndex = pickSubtitle(info.subs, heard, prefs)?.index ?? null; // suggestion; the client applies it only if the viewer has not chosen
      if (plan.mode === "direct") return { mode: "direct", url: `${base}/api/stream/${id}?exp=${exp}&sig=${sig}`, start: 0, subtitleIndex, ...common };

      const s = hls.start(row.path, plan, start);
      return { mode: "hls", url: `${base}/api/hls/${s.sid}/index.m3u8`, sid: s.sid, start, encoder: plan.video === "h264" ? hls.encoder : null, plan: { video: plan.video, audio: plan.audio, reasons: plan.reasons }, subtitleIndex, ...common };
    });

  // Direct play with HTTP range, signed URL or token.
  app.get<{ Params: { id: string }; Querystring: { exp?: string; sig?: string } }>("/api/stream/:id", async (req, reply) => {
    const id = Number(req.params.id);
    const { exp, sig } = req.query;
    if (!(sig && auth.verifyStream(id, Number(exp), sig)) && !auth.authenticate(bearer(req.headers.authorization)))
      return reply.code(401).send({ error: "unauthorized" });
    const row = db.prepare("SELECT path FROM media WHERE id = ? AND missing = 0").get(id) as { path: string } | undefined;
    if (!row || !(await present(row.path))) return reply.code(404).send();
    const size = (await stat(row.path)).size;
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    const range = match?.[1] || match?.[2] ? match : null;
    let start = 0;
    if (range) start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range?.[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) return reply.code(416).header("Content-Range", `bytes */${size}`).send();
    reply.header("Accept-Ranges", "bytes").header("Content-Length", end - start + 1).header("Access-Control-Allow-Origin", "*");
    const ct = { mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", ogg: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", aac: "audio/aac" }[extname(row.path).slice(1).toLowerCase()];
    if (ct) reply.type(ct);
    if (range) reply.code(206).header("Content-Range", `bytes ${start}-${end}/${size}`);
    return reply.send(createReadStream(row.path, { start, end }));
  });

  // HLS playlist + segments. The unguessable session id is the credential (needed for Cast receivers that cannot send headers).
  const serveHls = async (req: FastifyRequest<{ Params: { sid: string; name: string } }>, reply: FastifyReply) => {
    const { sid, name } = req.params;
    if (!/^[0-9a-f]{32}$/.test(sid) || !/^(index\.m3u8|seg\d{5}\.ts)$/.test(name)) return reply.code(400).send();
    const head = req.method === "HEAD";
    const s = hls.get(sid, !head);
    if (!s) return reply.code(404).send();
    const path = await hls.waitFor(s, name);
    if (!path) {
      if (name === "index.m3u8" && !s.tag && !s.done && hls.get(sid, !head) === s) {
        return reply.header("Retry-After", "1").header("Cache-Control", "no-store")
          .header("Access-Control-Allow-Origin", "*").code(503).send();
      }
      return reply.code(s.failed ? 500 : 404).send(s.failed ? { error: s.failed } : undefined);
    }
    if (head) {
      const file = await fsp.stat(path).catch(() => undefined);
      if (!file?.isFile()) return reply.code(404).send();
      reply.header("content-length", file.size);
    }
    reply.header("Access-Control-Allow-Origin", "*");
    if (name === "index.m3u8") {
      return reply.type("application/vnd.apple.mpegurl").header("cache-control", "no-store").send(head ? undefined : readFileSync(path));
    }
    return reply.type("video/mp2t").send(head ? undefined : createReadStream(path));
  };
  // Register HEAD first so Fastify preserves the file's length on the bodyless response.
  app.head<{ Params: { sid: string; name: string } }>("/api/hls/:sid/:name", serveHls);
  app.get<{ Params: { sid: string; name: string } }>("/api/hls/:sid/:name", serveHls);
  app.delete<{ Params: { sid: string } }>("/api/hls/:sid", async (req, reply) => {
    if (!/^[0-9a-f]{32}$/.test(req.params.sid)) return reply.code(400).send();
    hls.stop(req.params.sid);
    return reply.header("Access-Control-Allow-Origin", "*").send({ ok: true });
  });

  // Text subtitle -> WebVTT (extracted once, cached).
  app.get<{ Params: { id: string; file: string }; Querystring: { exp?: string; sig?: string } }>("/api/subtitles/:id/:file", async (req, reply) => {
    const id = Number(req.params.id);
    const m = /^(\d{1,3})\.vtt$/.exec(req.params.file);
    const { exp, sig } = req.query;
    if (!m) return reply.code(400).send();
    if (!(sig && auth.verifyStream(id, Number(exp), sig)) && !auth.authenticate(bearer(req.headers.authorization))) return reply.code(401).send({ error: "unauthorized" });
    const row = playbackRow(db, id);
    const idx = Number(m[1]);
    const track = row && infoOf(row).subs.find((s) => s.index === idx && s.text);
    if (!row || !track) return reply.code(404).send();
    const cache = join(o.dataDir, "subs", `${id}-${idx}.cache`);
    const stamp = async () => {
      const source = await fsp.stat(row.path, { bigint: true }).catch(() => undefined);
      if (!source?.isFile()) return undefined;
      return createHash("sha256").update(`${row.path}\0${source.size}\0${source.mtimeNs}`).digest("hex") + "\n";
    };
    const revision = await stamp();
    const saved = revision && await fsp.readFile(cache).catch(() => undefined);
    let bytes: Buffer;
    if (revision && saved && saved.toString("ascii", 0, revision.length) === revision) {
      bytes = saved.subarray(revision.length);
    } else {
      try {
        const { stdout } = await run(ffmpeg, ["-hide_banner", "-loglevel", "error", ...demuxer(row.path), "-i", row.path, "-map", `0:${idx}`, "-f", "webvtt", "-"], { timeout: 60_000, maxBuffer: 32 << 20, encoding: "buffer" });
        bytes = stdout;
      } catch { return reply.code(500).send({ error: "subtitle extraction failed" }); }
      if (revision && revision === await stamp()) {
        const pending = join(dirname(cache), `${randomUUID()}.tmp`);
        try {
          await fsp.writeFile(pending, Buffer.concat([Buffer.from(revision), bytes]));
          await fsp.rename(pending, cache);
        } catch { /* A cache write failure does not affect a successful extraction. */ }
        finally { await fsp.rm(pending, { force: true }).catch(() => {}); }
      }
    }
    return reply.header("Access-Control-Allow-Origin", "*").type("text/vtt; charset=utf-8").send(bytes);
  });

  return { app, auth };
}
