import { execFile, spawn, type ChildProcess } from "node:child_process";
import { demuxer } from "./logic/demuxer.js";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Plan } from "./logic/playback.js";

const run = promisify(execFile);

// ---- encoder detection ---------------------------------------------------------------------------

const HW_CANDIDATES = ["h264_nvenc", "h264_qsv", "h264_vaapi", "h264_amf"];

/** VAAPI (AMD/Intel on Linux) needs a render device and frames uploaded to the GPU; other encoders need neither. Global option, goes before -i. */
export const hwInit = (encoder: string): string[] => encoder === "h264_vaapi" ? ["-init_hw_device", `vaapi=va:${process.env.VAAPI_DEVICE ?? "/dev/dri/renderD128"}`, "-filter_hw_device", "va"] : [];
const VAAPI_UPLOAD = "format=nv12,hwupload";

type HlsPlan = Extract<Plan, { mode: "hls" }>;
/** Whole pipeline on the GPU (decode, scale, encode) when nothing needs a software filter. Tone-mapping and burned-in subtitles stay on the CPU. */
export const gpuPipeline = (encoder: string, plan: HlsPlan) => encoder === "h264_vaapi" && plan.video === "h264" && plan.burnSub == null && !plan.tonemap;
/** Input options for the GPU pipeline; must come before -i. */
const GPU_DECODE = ["-hwaccel", "vaapi", "-hwaccel_device", "va", "-hwaccel_output_format", "vaapi"];

/**
 * First H.264 encoder that actually works. A hardware encoder merely being listed by ffmpeg proves nothing
 * (no GPU, no driver), so each candidate does a one-frame test encode. `override` (env HW_ENCODER): "off" | encoder name.
 */
export async function detectEncoder(ffmpeg = "ffmpeg", override = process.env.HW_ENCODER ?? "auto"): Promise<string> {
  if (override === "off") return "libx264";
  const candidates = override === "auto" ? HW_CANDIDATES : [override];
  for (const enc of candidates) {
    try {
      await run(ffmpeg, ["-hide_banner", "-loglevel", "error", ...hwInit(enc), "-f", "lavfi", "-i", "color=c=black:s=256x144:d=0.1", ...(enc === "h264_vaapi" ? ["-vf", VAAPI_UPLOAD] : []), "-frames:v", "1", "-c:v", enc, "-f", "null", "-"], { timeout: 10_000 });
      return enc;
    } catch { /* not usable on this machine */ }
  }
  return "libx264";
}

const TONEMAP = "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p";

/** Software filter chain for a re-encode: HDR to SDR first (so a burned-in subtitle is not tone-mapped), then downscale. */
export const videoFilters = (plan: Extract<Plan, { mode: "hls" }>): string[] => [...(plan.tonemap ? [TONEMAP] : []), ...(plan.height ? [`scale=-2:${plan.height}`] : [])];

export function videoArgs(encoder: string, plan: HlsPlan, soft = false): string[] {
  if (plan.video === "none") return ["-vn"];
  if (plan.video === "copy") return ["-c:v", "copy"];
  const k = plan.bitrateK ?? 8000;
  const rate = ["-b:v", `${k}k`, "-maxrate", `${Math.round(k * 1.2)}k`, "-bufsize", `${k * 2}k`];
  const chain = videoFilters(plan);
  const gpu = !soft && gpuPipeline(encoder, plan);
  const vf = gpu ? [`scale_vaapi=${plan.height ? `w=-2:h=${plan.height}:` : ""}format=nv12`] : encoder === "h264_vaapi" ? [...chain, VAAPI_UPLOAD] : chain; // software filters first, then upload to the GPU
  const scale = vf.length && plan.burnSub == null ? ["-vf", vf.join(",")] : []; // burn-in uses -filter_complex instead
  const gop = ["-g", "96", "-keyint_min", "96", "-sc_threshold", "0"]; // regular keyframes so 4 s segments cut cleanly
  switch (encoder) {
    case "h264_nvenc": return ["-c:v", encoder, "-preset", "p4", "-profile:v", "high", "-pix_fmt", "yuv420p", ...rate, ...gop, ...scale];
    case "h264_qsv": return ["-c:v", encoder, "-preset", "medium", "-pix_fmt", "nv12", ...rate, ...gop, ...scale];
    case "h264_vaapi": return ["-c:v", encoder, "-profile:v", "high", ...rate, ...gop, ...scale];
    case "h264_amf": return ["-c:v", encoder, "-quality", "balanced", "-pix_fmt", "yuv420p", ...rate, ...gop, ...scale];
    default: return ["-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high", "-level", "4.1", "-pix_fmt", "yuv420p", ...rate, ...gop, ...scale];
  }
}

/** `soft`: skip GPU decode (the retry after a source the GPU could not decode). */
export function buildHlsArgs(file: string, plan: HlsPlan, startAt: number, encoder: string, outDir: string, soft = false): string[] {
  const audioMap = plan.audioIndex != null ? `0:${plan.audioIndex}` : "0:a:0?";
  // Bitmap cues may start before the nearest video keyframe. Read just that subtitle stream
  // from the beginning, leaving the original timestamps and the audio/video seek intact.
  const subtitlePreroll = plan.burnSub != null && plan.video !== "none" && startAt > 0;
  const subtitleInput = subtitlePreroll ? 1 : 0;
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin", ...hwInit(encoder),
    ...(startAt > 0 ? ["-ss", String(startAt)] : []),
    ...(!soft && gpuPipeline(encoder, plan) ? GPU_DECODE : []),
    ...demuxer(file), "-i", file,
    ...(subtitlePreroll ? ["-discard", "all", `-discard:${plan.burnSub}`, "none", ...demuxer(file), "-i", file] : []),
    ...(plan.video === "none" ? [] : plan.burnSub != null
      ? ["-filter_complex", `[0:v:0]${[...(plan.tonemap ? [TONEMAP] : []), "null"].join(",")}[b];[b][${subtitleInput}:${plan.burnSub}]overlay${plan.height ? `,scale=-2:${plan.height}` : ""}${encoder === "h264_vaapi" ? `,${VAAPI_UPLOAD}` : ""}[v]`, "-map", "[v]"]
      : ["-map", "0:v:0"]),
    "-map", audioMap,
    "-sn", "-dn",
    ...videoArgs(encoder, plan, soft),
    // After a seek, copied audio would include packets from before the seek point; re-encoding (cheap) trims it cleanly.
    ...(plan.audio === "copy" && startAt === 0 ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]),
    // Keep the source's real timestamps (no re-basing, no 1.4 s TS mux delay) so currentTime, subtitles and saved progress
    // all stay on the media timeline after a seek. -output_ts_offset was tried first: it leaves copied audio at the wrong time.
    "-copyts", "-muxdelay", "0", "-muxpreload", "0",
    "-f", "hls", "-hls_time", "4", "-hls_list_size", "0", "-hls_playlist_type", "event",
    "-hls_flags", "independent_segments", "-hls_segment_filename", join(outDir, "seg%05d.ts"),
    join(outDir, "index.m3u8"),
  ];
}

/** Live source (HDHomeRun / IPTV): always H.264+AAC, sliding window, no seeking. */
/** Software decode on purpose: IPTV/HDHomeRun sources are often interlaced MPEG-2, which VAAPI rejects, and a failed GPU attempt plus the retry outlasts the 20 s playlist wait. */
export function buildLiveArgs(url: string, encoder: string, outDir: string, pick: { audio?: number; sub?: number } = {}): string[] {
  const plan: HlsPlan = { mode: "hls", video: "h264", audio: "aac", bitrateK: 4000, height: 720, reasons: ["live"], burnSub: pick.sub };
  // A sharing app already sent 720p H.264/AAC (its PC did the encoding), so just re-segment it instead of encoding twice.
  const copy = /\/agent-relay\/[^/]+\/\d+\/hdhr\/auto\//.test(url) && pick.sub == null && pick.audio == null;
  return [
    // info (not error) so ffmpeg lists the input's audio/subtitle streams; -nostats keeps the log short
    "-hide_banner", "-loglevel", "info", "-nostats", "-nostdin", ...(copy ? [] : hwInit(encoder)), "-fflags", "+genpts+discardcorrupt",
    // Provider playlists are untrusted: only network protocols, so an m3u8 cannot pull in file: or other local sources.
    "-protocol_whitelist", "http,https,tcp,tls,crypto",
    // A stalled tuner or relay must end the process (15 s of silence) instead of holding a tuner and CPU until the idle timer fires; HLS inputs reconnect.
    "-rw_timeout", "15000000", ...(/\.m3u8(\?|$)/.test(url) ? ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"] : []),
    "-i", url,
    ...(pick.sub != null
      ? ["-filter_complex", `[0:v:0]null[b];[b][0:${pick.sub}]overlay,scale=-2:${plan.height}${encoder === "h264_vaapi" ? `,${VAAPI_UPLOAD}` : ""}[v]`, "-map", "[v]"]
      : ["-map", "0:v:0?"]),
    "-map", pick.audio != null ? `0:${pick.audio}` : "0:a:0?", "-sn", "-dn",
    ...(copy ? ["-c:v", "copy", "-c:a", "copy"] : [...videoArgs(encoder, plan, true), "-c:a", "aac", "-b:a", "160k", "-ac", "2"]),
    "-f", "hls", "-hls_time", "4", "-hls_list_size", "8", "-hls_flags", "delete_segments+independent_segments+omit_endlist",
    "-hls_segment_filename", join(outDir, "seg%05d.ts"), join(outDir, "index.m3u8"),
  ];
}

// ---- sessions -------------------------------------------------------------------------------------

export interface LiveTrack { index: number; lang: string | null; codec: string }
export interface HlsSession { sid: string; dir: string; proc: ChildProcess; lastAccess: number; startAt: number; done: boolean; failed?: string; tag?: string; audio?: LiveTrack[]; subs?: LiveTrack[] }

/** Subtitle codecs that are pictures (can be burned in with overlay); text ones (teletext, subrip...) cannot. */
const BITMAP_SUBS = new Set(["dvb_subtitle", "dvd_subtitle", "dvdsub", "hdmv_pgs_subtitle", "xsub"]);
/** The audio and picture-subtitle streams ffmpeg lists for an input ("Stream #0:1[0x1100](spa): Audio: ac3 ..."), read from its log. */
export function parseStreams(log: string): { audio: LiveTrack[]; subs: LiveTrack[] } {
  const audio: LiveTrack[] = [], subs: LiveTrack[] = [];
  for (const m of log.split("Output #0")[0].matchAll(/Stream #0:(\d+)(?:\[[^\]]*\])?(?:\((\w+)\))?[^:\n]*: (Audio|Subtitle): (\w+)/g)) {
    const t = { index: Number(m[1]), lang: m[2] && m[2] !== "und" ? m[2] : null, codec: m[4] };
    if (m[3] === "Audio") audio.push(t); else if (BITMAP_SUBS.has(t.codec)) subs.push(t);
  }
  return { audio, subs };
}

export interface HlsOpts {
  baseDir: string;
  encoder: string;
  ffmpeg?: string;
  maxSessions?: number;
  idleMs?: number;
  now?: () => number;
}

export class HlsManager {
  private sessions = new Map<string, HlsSession>();
  private o: Required<HlsOpts>;
  private timer?: NodeJS.Timeout;

  constructor(o: HlsOpts) {
    this.o = { maxSessions: 3, idleMs: 120_000, now: Date.now, ...o, ffmpeg: o.ffmpeg ?? "ffmpeg" }; // explicit `ffmpeg: undefined` must not win
    mkdirSync(this.o.baseDir, { recursive: true });
    this.timer = setInterval(() => this.sweep(), 15_000);
    this.timer.unref();
  }

  get encoder() { return this.o.encoder; }

  start(file: string, plan: Extract<Plan, { mode: "hls" }>, startAt: number): HlsSession {
    return this.spawnSession((dir, soft) => buildHlsArgs(file, plan, startAt, this.o.encoder, dir, soft), startAt, undefined, gpuPipeline(this.o.encoder, plan));
  }

  /** Live stream from a URL; `tag` groups sessions of one source so callers can cap them (countTag). */
  startLive(url: string, tag: string, pick: { audio?: number; sub?: number } = {}): HlsSession {
    return this.spawnSession((dir) => buildLiveArgs(url, this.o.encoder, dir, pick), 0, tag);
  }

  countTag(tag: string): number { return [...this.sessions.values()].filter((s) => s.tag === tag && !s.done).length; }

  /** `gpu`: the args use GPU decode; if ffmpeg dies before writing a playlist (codec the GPU cannot decode), run once more with software decode. */
  private spawnSession(args: (dir: string, soft: boolean) => string[], startAt: number, tag?: string, gpu = false): HlsSession {
    // Over the limit: evict the least recently used session rather than refusing to play.
    while (this.sessions.size >= this.o.maxSessions) {
      const lru = [...this.sessions.values()].sort((a, b) => a.lastAccess - b.lastAccess)[0];
      this.stop(lru.sid);
    }
    const sid = randomBytes(16).toString("hex"); // unguessable: the URL itself is the capability
    const dir = join(this.o.baseDir, sid);
    mkdirSync(dir, { recursive: true });
    const s: HlsSession = { sid, dir, proc: undefined as unknown as ChildProcess, lastAccess: this.o.now(), startAt, done: false, tag };
    const launch = (soft: boolean) => {
      const proc = spawn(this.o.ffmpeg, args(dir, soft), { stdio: ["ignore", "ignore", "pipe"] });
      s.proc = proc;
      let err = "", head = "";
      proc.stderr?.on("data", (b: Buffer) => {
        err = (err + b.toString()).slice(-2000);
        if (tag && !s.audio) { head += b.toString(); if (head.includes("Output #0") || head.length > 20_000) { const t = parseStreams(head); s.audio = t.audio; s.subs = t.subs; head = ""; } }
      });
      proc.on("error", (e) => { s.done = true; s.failed = tag ? "could not start ffmpeg" : e.message; });
      proc.on("close", (code, signal) => {
        if (code !== 0 && signal == null && gpu && !soft && !existsSync(join(dir, "index.m3u8"))) return launch(true);
        s.done = true;
        if (code !== 0 && signal == null) s.failed = tag ? (err.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, "[stream]").trim() || `ffmpeg exited with ${code}`) : err.trim() || `ffmpeg exited with ${code}`;
      });
    };
    launch(false);
    this.sessions.set(sid, s);
    return s;
  }

  get(sid: string, refresh = true): HlsSession | undefined {
    const s = this.sessions.get(sid);
    if (s && refresh) s.lastAccess = this.o.now();
    return s;
  }

  stop(sid: string): void {
    const s = this.sessions.get(sid);
    if (!s) return;
    this.sessions.delete(sid);
    if (!s.done) s.proc.kill("SIGKILL");
    s.proc.once("close", () => rmSync(s.dir, { recursive: true, force: true }));
    if (s.done) rmSync(s.dir, { recursive: true, force: true });
  }

  sweep(): void {
    for (const s of [...this.sessions.values()]) if (this.o.now() - s.lastAccess > this.o.idleMs) this.stop(s.sid);
  }

  stopAll(): void {
    clearInterval(this.timer);
    for (const sid of [...this.sessions.keys()]) this.stop(sid);
  }

  get size() { return this.sessions.size; }

  /** Resolve once `name` exists (or the encoder died / timeout). Playlist additionally needs a first segment listed. */
  async waitFor(s: HlsSession, name: string, timeoutMs = 20_000): Promise<string | undefined> {
    const path = join(s.dir, name);
    const t0 = Date.now();
    while (this.sessions.get(s.sid) === s && Date.now() - t0 < timeoutMs) {
      if (existsSync(path)) {
        if (name !== "index.m3u8" || readFileSync(path, "utf8").includes("#EXTINF")) return path;
      }
      if (s.done && !existsSync(path)) return undefined;
      await new Promise((r) => setTimeout(r, 100));
    }
    return undefined;
  }
}
