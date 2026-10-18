import test from "node:test";
import assert from "node:assert/strict";

// Minimal Web Audio stand-in: counts contexts and records what was built.
function setup(opts: { failSource?: boolean } = {}) {
  const log = { contexts: 0, closed: 0, resumed: 0, filters: [] as { Q: { value: number }; gain: { value: number } }[] };
  const param = () => ({ value: 0 });
  const node = (): Record<string, unknown> => { const n: Record<string, unknown> = { connect: (x: unknown) => x }; return n; };
  class Ctx {
    state = "suspended"; destination = node();
    constructor() { log.contexts++; }
    createGain() { return Object.assign(node(), { gain: param() }); }
    createBiquadFilter() { const f = Object.assign(node(), { type: "", frequency: param(), Q: param(), gain: param() }); log.filters.push(f as never); return f; }
    createAnalyser() { return node(); }
    createMediaElementSource() { if (opts.failSource) throw new Error("already connected"); return node(); }
    resume() { log.resumed++; this.state = "running"; return Promise.resolve(); }
    close() { log.closed++; return Promise.resolve(); }
  }
  const store = new Map<string, string>();
  Object.assign(globalThis, {
    AudioContext: Ctx,
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
    document: { addEventListener() {} },
  });
  const video = { addEventListener() {} };
  return { log, video, store };
}
// The module keeps its graph in module state, so these run in order against one instance.
const { log, video } = setup();
// @ts-ignore plain browser ES module without types
const fx: any = await import("../../../web/audiofx.js");

test("no graph for a title that needs nothing; leveling builds it once and applies the gain", () => {
  fx.setTrackGain(video, null);
  assert.equal(log.contexts, 0); // plain playback never goes through Web Audio
  fx.setTrackGain(video, -6);
  fx.setTrackGain(video, -6);
  assert.equal(log.contexts, 1);
});

test("the ten filters get a Q (an AudioParam) and the EQ gains, and the context is resumed", () => {
  fx.setEq({ on: true, bands: Array(10).fill(3) });
  assert.equal(log.filters.length, 10);
  assert.ok(log.filters.every((f) => f.Q.value === 1.4 && f.gain.value === 3));
  assert.ok(log.resumed >= 1);
  fx.setEq({ on: false, bands: Array(10).fill(3) });
  assert.ok(log.filters.every((f) => f.gain.value === 0));
});

test("the analyser is the tapped node of the same graph", () => {
  assert.ok(fx.analyser(video));
  assert.equal(log.contexts, 1);
});
