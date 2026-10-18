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
const { log, video } = setup({ failSource: true });
// @ts-ignore plain browser ES module without types
const fx: any = await import("../../../web/audiofx.js");

test("a graph that fails to build is never retried and its context is closed", () => {
  fx.setTrackGain(video, -3);
  fx.setTrackGain(video, -3);
  assert.equal(fx.analyser(video), undefined);
  assert.equal(log.contexts, 1);
  assert.equal(log.closed, 1);
});
