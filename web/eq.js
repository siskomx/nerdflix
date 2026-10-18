// Equalizer maths (no DOM, so it is unit tested from server/src/logic/eq.test.ts).
export const BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const MAX_DB = 12;

export const PRESETS = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  "Bass boost": [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  "Treble boost": [0, 0, 0, 0, 0, 0, 2, 4, 5, 6],
  Vocal: [-2, -2, -1, 1, 3, 3, 2, 0, -1, -2],
  Rock: [5, 4, 2, -1, -2, -1, 2, 4, 5, 5],
  Pop: [-1, 1, 3, 4, 3, 0, -1, -1, 1, 2],
  Jazz: [3, 2, 1, 2, -2, -2, 0, 1, 2, 3],
  Classical: [4, 3, 2, 1, -1, -1, 0, 2, 3, 4],
  Electronic: [5, 4, 1, 0, -2, 2, 1, 1, 4, 5],
};

export const clampDb = (v) => Math.max(-MAX_DB, Math.min(MAX_DB, Number.isFinite(+v) ? +v : 0));

/** Spread three simple sliders (dB) over the ten bands: bass low, mid centre, treble high, blended smoothly in between. */
export function simpleToBands({ bass = 0, mid = 0, treble = 0 }) {
  return BANDS.map((f) => {
    const t = Math.log2(f / BANDS[0]) / Math.log2(BANDS[9] / BANDS[0]); // 0 at 31 Hz .. 1 at 16 kHz
    const b = Math.max(0, 1 - t / 0.45), tr = Math.max(0, (t - 0.55) / 0.45), m = Math.max(0, 1 - Math.abs(t - 0.5) / 0.3);
    return Math.round(clampDb(bass * b + mid * m + treble * tr) * 10) / 10;
  });
}

/** Anything stored or typed becomes ten numbers in range. */
export const cleanBands = (b) => BANDS.map((_, i) => clampDb(Array.isArray(b) ? b[i] : 0));
