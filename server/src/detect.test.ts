import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "./library.js";
import { detectMarkers } from "./detect.js";
import { FP_RATE } from "./logic/fingerprint.js";

const tones = (secs: number, seed: number, themed: boolean) => { // themed = the shared music, otherwise per-episode "dialogue"
  const out = new Int16Array(secs * FP_RATE);
  for (let i = 0; i < out.length; i++) {
    const seg = Math.floor(i / (themed ? 0.3 * FP_RATE : 2000)), k = themed ? 1 : seed;
    out[i] = 6000 * Math.sin((2 * Math.PI * (300 + ((seg * 7919 * k) % 2500)) * i) / FP_RATE) + (themed ? 4000 * Math.sin((2 * Math.PI * (500 + ((seg * 104729) % 2000)) * i) / FP_RATE) * (seg % 2) : 0);
  }
  return out;
};
const cat = (...p: Int16Array[]) => { const o = new Int16Array(p.reduce((n, a) => n + a.length, 0)); let at = 0; for (const a of p) { o.set(a, at); at += a.length; } return o; };

test("detectMarkers: shared opening becomes an intro marker, existing markers are kept", async () => {
  const d = openDb(":memory:");
  const add = d.prepare("INSERT INTO media (path, title, kind, size, show_key, season, episode, duration) VALUES (?, ?, 'video', 1, 'show', 1, ?, 1500)");
  const ids = [1, 2, 3].map((e) => Number(add.run(`/e${e}.mkv`, `Ep ${e}`, e).lastInsertRowid));
  d.prepare("INSERT INTO markers (media_id, kind, start, end) VALUES (?, 'intro', 1, 2)").run(ids[2]); // hand-set, must stay
  const lead = [10, 25, 5]; // seconds of episode-specific audio before the theme
  const pcm = async (path: string, _secs: number, fromEnd: boolean) => {
    const e = Number(path[2]);
    return fromEnd ? tones(60, e + 40, false) : cat(tones(lead[e - 1], e + 3, false), tones(20, 0, true), tones(120, e + 20, false));
  };
  const r = await detectMarkers(d, "ffmpeg", pcm);
  assert.equal(r.intros, 2);
  const m = d.prepare("SELECT media_id, start, end FROM markers WHERE kind = 'intro' ORDER BY media_id").all() as { media_id: number; start: number; end: number }[];
  assert.equal(m.length, 3);
  assert.ok(Math.abs(m[0].start - 10) < 3 && Math.abs(m[0].end - 30) < 2, JSON.stringify(m[0]));
  assert.ok(Math.abs(m[1].start - 25) < 3, JSON.stringify(m[1]));
  assert.deepEqual([m[2].start, m[2].end], [1, 2]);
  assert.equal(r.credits, 0);
});
