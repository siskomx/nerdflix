import { demuxer } from "./demuxer.js";
/** Offline-download copy of a video: 720p max, ~2.5 Mbit/s H.264 + stereo AAC in MP4 with the index up front, so any phone plays it. */
export const downloadArgs = (input: string, _plan: null, out: string) =>
  ["-v", "error", "-y", ...demuxer(input), "-i", input, "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-maxrate", "2500k", "-bufsize", "5000k",
    "-vf", "scale=-2:'min(720,ih)'", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-b:a", "128k", "-movflags", "+faststart", out];
