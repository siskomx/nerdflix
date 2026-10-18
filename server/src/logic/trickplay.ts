import { demuxer } from "./demuxer.js";
export const THUMB_W = 160;
const COLS = 10;
const MAX_FRAMES = 600;

export interface TrickPlan { interval: number; count: number; cols: number; rows: number; w: number; h: number }

/** Sprite-sheet layout for a video: one thumbnail every `interval` seconds (10 s, stretched for long films so there are at most MAX_FRAMES). */
export function planTrickplay(duration: number, width: number, height: number): TrickPlan | undefined {
  if (!(duration > 20) || !(width > 0) || !(height > 0)) return undefined;
  const interval = Math.max(10, Math.ceil(duration / MAX_FRAMES));
  const count = Math.max(1, Math.floor(duration / interval));
  const h = Math.max(2, 2 * Math.round((THUMB_W * height) / width / 2)); // ffmpeg scale=W:-2 keeps the height even
  return { interval, count, cols: COLS, rows: Math.ceil(count / COLS), w: THUMB_W, h };
}

/** ffmpeg arguments that write the whole sheet as one JPEG. Decodes keyframes only and few threads: a thumbnail every 10+ s does not need every frame (4K HEVC took ~78x less CPU and no longer starves live playback). */
export const trickplayArgs = (input: string, p: TrickPlan, out: string) =>
  ["-v", "error", "-y", "-skip_frame", "nokey", "-threads", "2", ...demuxer(input), "-i", input, "-an", "-sn", "-vf", `fps=1/${p.interval},scale=${p.w}:-2,tile=${p.cols}x${p.rows}`, "-frames:v", "1", "-q:v", "6", out];
