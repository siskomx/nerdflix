/** Tiny audio fingerprint for finding the part two episodes share (title music, recap-free intros, credits). Not Chromaprint: one byte per 0.1 s, enough for identical audio. */
export const FP_RATE = 8000;
export const FP_HOP = 800; // samples per frame = 0.1 s
export const FRAME_SEC = FP_HOP / FP_RATE;
const FREQS = [250, 400, 640, 1000, 1500, 2200, 2800, 3300, 3700];

/** Energy of the frame in nine bands (Goertzel). */
function bands(pcm: Int16Array, from: number): number[] {
  return FREQS.map((f) => {
    const w = 2 * Math.cos((2 * Math.PI * f) / FP_RATE);
    let s1 = 0, s2 = 0;
    for (let i = 0; i < FP_HOP; i++) { const s = pcm[from + i] + w * s1 - s2; s2 = s1; s1 = s; }
    return Math.max(1, s1 * s1 + s2 * s2 - w * s1 * s2);
  }).map(Math.log);
}

/** One byte per frame: how the spectral shape (bits 0-6) and loudness (bit 7) moved since the previous frame. */
export function fingerprint(pcm: Int16Array): Uint8Array {
  const n = Math.floor(pcm.length / FP_HOP), out = new Uint8Array(Math.max(0, n - 1));
  let prev = n > 0 ? bands(pcm, 0) : [];
  for (let f = 1; f < n; f++) {
    const cur = bands(pcm, f * FP_HOP);
    let b = 0;
    for (let i = 0; i < 7; i++) if (cur[i] - cur[i + 1] > prev[i] - prev[i + 1]) b |= 1 << i;
    if (cur.reduce((x, y) => x + y, 0) > prev.reduce((x, y) => x + y, 0)) b |= 128;
    out[f - 1] = b;
    prev = cur;
  }
  return out;
}

const bits = (x: number) => { let n = 0; for (; x; x &= x - 1) n++; return n; };

export interface Run { a: number; b: number; length: number } // frame indexes into each fingerprint
/** Longest stretch where `a` and `b` agree (up to 2 differing bits per frame, up to 3 bad frames in a row tolerated). */
export function commonRun(a: Uint8Array, b: Uint8Array, minFrames: number): Run | undefined {
  let best: Run | undefined;
  for (let d = -(a.length - 1); d < b.length; d++) { // b index = a index + d
    let start = -1, last = -1, miss = 0;
    const close = () => { if (start >= 0 && last - start + 1 >= minFrames && (!best || last - start + 1 > best.length)) best = { a: start, b: start + d, length: last - start + 1 }; start = -1; miss = 0; };
    for (let i = Math.max(0, -d); i < a.length && i + d < b.length; i++) {
      if (bits(a[i] ^ b[i + d]) <= 2) { if (start < 0) start = i; last = i; miss = 0; }
      else if (start >= 0 && ++miss > 3) close();
    }
    close();
  }
  return best;
}
