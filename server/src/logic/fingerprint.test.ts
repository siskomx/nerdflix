import { test } from "node:test";
import assert from "node:assert/strict";
import { FP_RATE, FRAME_SEC, commonRun, fingerprint } from "./fingerprint.js";

// A made-up "theme": tones that change every 0.3 s, plus per-episode noise and different lead-in material.
const theme = (secs: number) => {
  const out = new Int16Array(secs * FP_RATE);
  for (let i = 0; i < out.length; i++) {
    const seg = Math.floor(i / (0.3 * FP_RATE)), f = 300 + ((seg * 7919) % 2500), g = 500 + ((seg * 104729) % 2000);
    out[i] = 6000 * Math.sin((2 * Math.PI * f * i) / FP_RATE) + 4000 * Math.sin((2 * Math.PI * g * i) / FP_RATE) * (seg % 2);
  }
  return out;
};
const noisy = (seed: number, secs: number) => { // deterministic "dialogue": random-ish tones that differ per episode
  const out = new Int16Array(secs * FP_RATE); let x = seed;
  for (let i = 0; i < out.length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; const seg = Math.floor(i / 2000); out[i] = 3000 * Math.sin((2 * Math.PI * (200 + ((seg * seed) % 3000)) * i) / FP_RATE) + ((x >> 16) % 600) - 300; }
  return out;
};
const cat = (...p: Int16Array[]) => { const o = new Int16Array(p.reduce((n, a) => n + a.length, 0)); let at = 0; for (const a of p) { o.set(a, at); at += a.length; } return o; };

test("commonRun finds a shared theme at different offsets", () => {
  const t = theme(20);
  const a = fingerprint(cat(noisy(11, 30), t, noisy(12, 20)));
  const b = fingerprint(cat(noisy(31, 8), t, noisy(32, 40)));
  const r = commonRun(a, b, 150)!;
  assert.ok(r, "found a run");
  assert.ok(Math.abs(r.a * FRAME_SEC - 30) < 1.5, `starts near 30 s in a, got ${r.a * FRAME_SEC}`);
  assert.ok(Math.abs(r.b * FRAME_SEC - 8) < 1.5, `starts near 8 s in b, got ${r.b * FRAME_SEC}`);
  assert.ok(Math.abs(r.length * FRAME_SEC - 20) < 2, `about 20 s long, got ${r.length * FRAME_SEC}`);
});

test("commonRun: unrelated audio has no run of 15 s", () => {
  assert.equal(commonRun(fingerprint(noisy(5, 40)), fingerprint(noisy(9, 40)), 150), undefined);
});
