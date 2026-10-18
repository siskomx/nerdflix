import type { ProbeInfo } from "./probe.js";

/** What a client can decode, as reported by the client itself (e.g. from canPlayType). */
export interface Caps {
  containers: string[]; // "mp4" | "webm" | "mkv" | "mp3" | "flac" ...
  video: string[]; // ffmpeg codec names: "h264" | "hevc" | "vp9" | "av1"
  audio: string[]; // "aac" | "mp3" | "opus" | "flac" | "vorbis" | "ac3" | "eac3"
}

/** Fixed capability set for casting: receivers want HLS with H.264 + AAC. No progressive containers. */
export const CAST_CAPS: Caps = { containers: [], video: ["h264"], audio: ["aac", "mp3"] };
export const CAST_MAX_HEIGHT = 1080;

export interface PlayOpts {
  audioIndex?: number; // absolute stream index
  maxHeight?: number; // quality cap
  forceTranscode?: boolean;
  burnSub?: number; // bitmap subtitle stream index to burn into the picture
}

export type Plan =
  | { mode: "direct" }
  | {
      mode: "hls";
      video: "copy" | "h264" | "none";
      audio: "copy" | "aac";
      audioIndex?: number;
      height?: number; // downscale target
      bitrateK?: number; // video bitrate when transcoding
      tonemap?: boolean; // HDR source re-encoded to SDR
      burnSub?: number;
      reasons: string[];
    };

const EXT_CONTAINER: Record<string, string> = {
  mp4: "mp4", m4v: "mp4", mov: "mp4", webm: "webm", mkv: "mkv", avi: "avi", ts: "ts", m2ts: "ts", mts: "ts",
  mp3: "mp3", m4a: "mp4", aac: "aac", flac: "flac", wav: "wav", ogg: "ogg", opus: "ogg",
};
export const containerOfExt = (ext: string) => EXT_CONTAINER[ext.replace(/^\./, "").toLowerCase()] ?? ext.toLowerCase();

// MPEG-TS (our HLS segments) can carry these without re-encoding.
const TS_VIDEO = new Set(["h264", "hevc"]);
const TS_AUDIO = new Set(["aac", "mp3"]);

const BITRATE_K = (h: number) => (h > 1500 ? 20000 : h > 900 ? 8000 : h > 650 ? 4000 : h > 400 ? 1800 : 900);

export function decidePlayback(info: ProbeInfo, ext: string, caps: Caps, opts: PlayOpts = {}, isAudio = false): Plan {
  const container = containerOfExt(ext);
  const acodec = info.acodec;
  const defaultAudio = info.audio.find((a) => a.default) ?? info.audio[0];
  const chosen = opts.audioIndex != null ? info.audio.find((a) => a.index === opts.audioIndex) : defaultAudio;
  const chosenCodec = chosen?.codec ?? acodec;
  const nonDefaultAudio = !!chosen && !!defaultAudio && chosen.index !== defaultAudio.index;

  const audioOk = !chosenCodec || caps.audio.includes(chosenCodec);
  const containerOk = caps.containers.includes(container);
  const videoOk = isAudio || !info.vcodec || caps.video.includes(info.vcodec);
  const tooTall = !isAudio && !!opts.maxHeight && (info.height ?? 0) > opts.maxHeight;

  const reasons: string[] = [];
  if (!containerOk) reasons.push(`container ${container} not supported`);
  if (!videoOk) reasons.push(`video ${info.vcodec} not supported`);
  if (!audioOk) reasons.push(`audio ${chosenCodec} not supported`);
  if (nonDefaultAudio) reasons.push("non-default audio track");
  if (tooTall) reasons.push(`taller than ${opts.maxHeight}p`);
  if (opts.forceTranscode) reasons.push("forced");
  const burn = isAudio ? undefined : opts.burnSub;
  if (burn != null) reasons.push("burn-in subtitles");
  if (!reasons.length) return { mode: "direct" };

  if (isAudio) return { mode: "hls", video: "none", audio: chosenCodec && TS_AUDIO.has(chosenCodec) && caps.audio.includes(chosenCodec) ? "copy" : "aac", audioIndex: chosen?.index, reasons };

  // Re-encode video only when the client cannot decode it (or must be shrunk); otherwise remux with -c copy.
  const needVideo = !videoOk || tooTall || !TS_VIDEO.has(info.vcodec ?? "") || !!opts.forceTranscode || burn != null;
  const height = tooTall ? opts.maxHeight : undefined;
  return {
    mode: "hls",
    video: needVideo ? "h264" : "copy",
    audio: chosenCodec && TS_AUDIO.has(chosenCodec) && caps.audio.includes(chosenCodec) ? "copy" : "aac",
    audioIndex: chosen?.index,
    ...(needVideo ? { height, bitrateK: BITRATE_K(height ?? info.height ?? 1080), ...(info.hdr ? { tonemap: true } : {}), ...(burn != null ? { burnSub: burn } : {}) } : {}),
    reasons,
  };
}
