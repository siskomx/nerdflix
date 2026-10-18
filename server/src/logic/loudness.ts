// Volume leveling: how many dB to add so tracks play at a similar loudness. ReplayGain 2 reference is -18 LUFS.
export const TARGET_LUFS = -18;
const MIN_GAIN = -20, MAX_GAIN = 6; // a track with a boost above +6 dB would mostly clip; a cut beyond -20 dB is a bad measurement

export const clampGain = (db: number) => Math.max(MIN_GAIN, Math.min(MAX_GAIN, db));

/** "-6.54 dB" (ReplayGain tag) to -6.54, or undefined if it is not a number. */
export function parseReplayGain(v?: string): number | undefined {
  const m = /^\s*([+-]?\d+(?:\.\d+)?)\s*(?:dB)?\s*$/i.exec(v ?? "");
  return m ? clampGain(Number(m[1])) : undefined;
}

/** Gain for a measured integrated loudness (LUFS). */
export const gainFromLufs = (lufs: number) => (Number.isFinite(lufs) ? clampGain(Math.round((TARGET_LUFS - lufs) * 100) / 100) : undefined);

/** Read `input_i` from the JSON block that `ffmpeg -af loudnorm=print_format=json` prints on stderr. */
export function parseLoudnorm(stderr: string): number | undefined {
  const m = /\{[^{}]*"input_i"\s*:\s*"?(-?\d+(?:\.\d+)?|-inf)"?[^{}]*\}/.exec(stderr);
  if (!m || m[1] === "-inf") return undefined; // silent file: nothing to measure
  return gainFromLufs(Number(m[1]));
}
