import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore plain browser ES module without types
import { BANDS, PRESETS, cleanBands, simpleToBands } from "../../../web/eq.js";

test("presets are ten bands inside +-12 dB and Flat is flat", () => {
  for (const [name, p] of Object.entries(PRESETS) as [string, number[]][]) { assert.equal(p.length, BANDS.length, name); assert.ok(p.every((v) => Math.abs(v) <= 12), name); }
  assert.ok((PRESETS as Record<string, number[]>).Flat.every((v) => v === 0));
});

test("simple sliders: bass lifts the low end only, treble the top, zero is flat", () => {
  assert.deepEqual(simpleToBands({}), Array(10).fill(0));
  const b = simpleToBands({ bass: 6 }) as number[];
  assert.equal(b[0], 6);
  assert.ok(b[0] >= b[1] && b[1] >= b[2] && b[2] > b[3]);
  assert.ok(b.slice(5).every((v) => v === 0));
  const t = simpleToBands({ treble: -6 }) as number[];
  assert.equal(t[9], -6);
  assert.ok(t.slice(0, 5).every((v) => v === 0));
  assert.equal(Math.max(...(simpleToBands({ bass: 12, mid: 12, treble: 12 }) as number[])), 12); // clamped
});

test("cleanBands repairs bad stored data", () => {
  assert.deepEqual(cleanBands(undefined), Array(10).fill(0));
  assert.deepEqual(cleanBands([40, "x", -40, 3]), [12, 0, -12, 3, 0, 0, 0, 0, 0, 0]);
});
