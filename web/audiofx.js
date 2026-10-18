// Web Audio chain for the main <video> element: volume leveling gain, then a 10-band equalizer. The element is only routed through
// Web Audio once something needs it, because a suspended AudioContext would silence it.
import { BANDS, cleanBands } from "./eq.js";

const LEVEL_KEY = "hmp_level", EQ_KEY = "hmp_eq";
let ctx, gain, filters, vid, tapped, failed, db = 0;

const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

export const levelingOn = () => read(LEVEL_KEY) !== "off";
export function setLeveling(on) { write(LEVEL_KEY, on ? "on" : "off"); apply(); }

/** Equalizer state: { on, bands: ten dB values }. */
export function eqState() {
  try { const s = JSON.parse(read(EQ_KEY) || "{}"); return { on: !!s.on, bands: cleanBands(s.bands) }; } catch { return { on: false, bands: cleanBands() }; }
}
export function setEq(state) {
  const s = { on: !!state.on, bands: cleanBands(state.bands) };
  write(EQ_KEY, JSON.stringify(s));
  if (vid && s.on) ensureGraph();
  apply();
}

function ensureGraph() {
  if (ctx || !vid || failed) return;
  try {
    ctx = new AudioContext();
    gain = ctx.createGain();
    filters = BANDS.map((f, i) => Object.assign(ctx.createBiquadFilter(), { type: i === 0 ? "lowshelf" : i === BANDS.length - 1 ? "highshelf" : "peaking" })); // Q is an AudioParam: assigning it throws
    filters.forEach((n, i) => { n.frequency.value = BANDS[i]; n.Q.value = 1.4; });
    let tail = ctx.createMediaElementSource(vid).connect(gain);
    for (const n of filters) tail = tail.connect(n);
    tapped = ctx.createAnalyser();
    tail.connect(tapped);
    tail.connect(ctx.destination);
    const wake = () => ctx && ctx.state !== "running" && ctx.resume().catch(() => {});
    vid.addEventListener("play", wake);
    document.addEventListener("pointerdown", wake, { passive: true }); document.addEventListener("keydown", wake, { passive: true }); // autoplay policy: resume on the first gesture
  } catch {
    // Never retry: a half-built graph can leave the element routed into a context that makes no sound, and each retry would leak another context.
    failed = true; ctx?.close().catch(() => {}); ctx = gain = filters = tapped = undefined;
  }
}

function apply() {
  if (!ctx) return;
  gain.gain.value = levelingOn() ? 10 ** (db / 20) : 1;
  const eq = eqState();
  filters.forEach((n, i) => { n.gain.value = eq.on ? eq.bands[i] : 0; });
  if (ctx.state !== "running") ctx.resume().catch(() => {});
}

/** Analyser node for the visualiser (builds the graph on first use); undefined if Web Audio is unavailable. */
export function analyser(video) {
  vid = video;
  ensureGraph();
  apply();
  return tapped;
}

/** Called for every title before it plays; gainDb is the loudness correction (null = unknown). */
export function setTrackGain(video, gainDb) {
  vid = video;
  db = gainDb ?? 0;
  if ((gainDb != null && levelingOn()) || eqState().on) ensureGraph();
  apply();
}
