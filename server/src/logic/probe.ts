import type { Chapter } from "./markers.js";
import { parseFfprobeChapters } from "./markers.js";
import { parseReplayGain } from "./loudness.js";

export interface Track {
  index: number; // absolute stream index in the file (use with ffmpeg -map 0:<index>)
  codec: string;
  lang?: string;
  title?: string;
  channels?: number;
  default?: boolean;
  forced?: boolean;
  sdh?: boolean; // hearing-impaired variant
  text?: boolean; // subtitle only: text-based (extractable to WebVTT) vs bitmap
}

export interface ProbeInfo {
  duration?: number;
  container?: string;
  width?: number;
  height?: number;
  vcodec?: string;
  hdr?: boolean; // HDR10 / HLG video: needs tone-mapping when re-encoded for an SDR screen
  acodec?: string;
  audio: Track[];
  subs: Track[];
  chapters: Chapter[];
  tags: { title?: string; artist?: string; album?: string; track?: number; year?: number; gain?: number };
}

const TEXT_SUBS = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text"]);

interface RawStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  channels?: number;
  color_transfer?: string;
  tags?: Record<string, string>;
  disposition?: Record<string, number>;
}

const tag = (t: Record<string, string> | undefined, k: string) => {
  if (!t) return undefined;
  const key = Object.keys(t).find((x) => x.toLowerCase() === k);
  return key ? t[key] : undefined;
};

/** Parse `ffprobe -show_format -show_streams -show_chapters -print_format json` output. */
export function parseProbe(json: string): ProbeInfo {
  const j = JSON.parse(json) as { streams?: RawStream[]; format?: { format_name?: string; duration?: string; tags?: Record<string, string> } };
  const info: ProbeInfo = { audio: [], subs: [], chapters: parseFfprobeChapters(json), tags: {} };
  const dur = Number(j.format?.duration);
  if (Number.isFinite(dur) && dur > 0) info.duration = dur;
  info.container = j.format?.format_name?.split(",")[0];

  for (const s of j.streams ?? []) {
    const codec = s.codec_name ?? "unknown";
    const lang = tag(s.tags, "language");
    const title = tag(s.tags, "title");
    const base: Track = { index: s.index, codec, ...(lang && lang !== "und" ? { lang } : {}), ...(title ? { title } : {}) };
    if (s.codec_type === "video" && !s.disposition?.attached_pic) {
      if (info.vcodec === undefined) {
        info.vcodec = codec;
        info.hdr = s.color_transfer === "smpte2084" || s.color_transfer === "arib-std-b67";
        info.width = s.width;
        info.height = s.height;
      }
    } else if (s.codec_type === "audio") {
      info.audio.push({ ...base, channels: s.channels, default: !!s.disposition?.default });
      info.acodec ??= codec;
    } else if (s.codec_type === "subtitle") {
      info.subs.push({
        ...base,
        default: !!s.disposition?.default,
        forced: !!s.disposition?.forced,
        sdh: !!s.disposition?.hearing_impaired || /sdh|hearing|\bcc\b/i.test(title ?? ""),
        text: TEXT_SUBS.has(codec),
      });
    }
  }

  const ft = j.format?.tags;
  const year = Number((tag(ft, "date") ?? tag(ft, "year") ?? "").slice(0, 4));
  info.tags = {
    title: tag(ft, "title"),
    artist: tag(ft, "artist") ?? tag(ft, "album_artist"),
    album: tag(ft, "album"),
    track: Number.parseInt(tag(ft, "track") ?? "", 10) || undefined,
    year: year > 1800 ? year : undefined,
    gain: parseReplayGain(tag(ft, "replaygain_track_gain")),
  };
  return info;
}
