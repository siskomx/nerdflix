// Music visualiser: real spectrum from the device's own Web Audio analyser (nothing comes from the server, so it follows
// whatever is actually playing: library tracks, radio, offline files). Canvas 2D, ~64 log-spaced bars plus a bass-driven glow.
import { analyser } from "./audiofx.js";

const KEY = "hmp_viz";
export const vizOn = () => { try { return localStorage.getItem(KEY) !== "off"; } catch { return true; } };
export function setViz(on) { try { localStorage.setItem(KEY, on ? "on" : "off"); } catch { /* private mode */ } }

export const STYLES = ["auto", "bars", "mirror", "wave", "circle", "rings", "aurora", "stars", "galaxy", "night", "dancer", "cozy", "birthday", "christmas", "halloween", "fireworks", "hearts"];
export const vizStyle = () => { try { const s = localStorage.getItem("hmp_viz_style"); return STYLES.includes(s) ? s : "auto"; } catch { return "auto"; } };
export function setVizStyle(s) { try { localStorage.setItem("hmp_viz_style", s); } catch { /* private mode */ } }

const BARS = 64;
const CYCLE = ["bars", "mirror", "wave", "circle", "rings", "aurora", "stars", "galaxy", "night", "dancer", "cozy"]; // what "auto" rotates through, every 25 s
// Seasonal styles join the Auto rotation only around their date (Birthday is manual only).
function seasonal(d = new Date()) {
  const m = d.getMonth() + 1, day = d.getDate();
  return [m === 12 && day <= 26 && "christmas", (m === 12 && day >= 27 || m === 1 && day <= 2) && "fireworks", m === 2 && day >= 7 && day <= 14 && "hearts", m === 10 && day >= 24 && "halloween"].filter(Boolean);
}
const SKIP_GLOW = ["aurora", "night", "galaxy", "stars", "dancer", "cozy", "birthday", "christmas", "halloween", "fireworks", "hearts"];
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;

const DRAW = {
  bars({ g, w, hgt, lvl, hue, peaks }) {
    const bw = w / BARS, maxH = hgt * 0.45;
    for (let i = 0; i < BARS; i++) {
      const bh = Math.max(2, lvl[i] ** 1.4 * maxH), x = i * bw;
      g.fillStyle = `hsl(${hue + i * 1.2},75%,${48 + lvl[i] * 22}%)`;
      g.fillRect(x + 1, hgt - bh, bw - 2, bh);
      g.fillStyle = "#fff9";
      g.fillRect(x + 1, hgt - peaks[i] ** 1.4 * maxH - 4, bw - 2, 2);
    }
  },
  // Bars grow up and down from the middle line, bass in the centre and treble at the edges.
  mirror({ g, w, hgt, lvl, hue }) {
    const bw = w / (BARS * 2), mid = hgt * 0.5, maxH = hgt * 0.4;
    for (let i = 0; i < BARS; i++) {
      const bh = Math.max(2, lvl[i] ** 1.3 * maxH);
      g.fillStyle = `hsl(${hue + i * 1.6},75%,${50 + lvl[i] * 20}%)`;
      for (const x of [w / 2 + i * bw, w / 2 - (i + 1) * bw]) { g.fillRect(x + 1, mid - bh, bw - 2, bh); g.fillRect(x + 1, mid, bw - 2, bh * 0.6); }
    }
  },
  // The actual waveform, drawn as a glowing line.
  wave({ g, w, hgt, hue, an, wave, bass }) {
    an.getByteTimeDomainData(wave);
    const step = Math.max(1, Math.floor(wave.length / 512));
    g.beginPath();
    for (let i = 0, n = 0; i < wave.length; i += step, n++) { const x = (i / wave.length) * w, y = hgt / 2 + ((wave[i] - 128) / 128) * hgt * (0.3 + bass * 0.2); n ? g.lineTo(x, y) : g.moveTo(x, y); }
    g.lineJoin = "round"; g.lineWidth = 6; g.strokeStyle = `hsla(${hue},85%,60%,.25)`; g.stroke();
    g.lineWidth = 2.5; g.strokeStyle = `hsl(${hue + 20},90%,70%)`; g.stroke();
  },
  // Bars around a pulsing ring that turns with the music.
  circle({ g, w, hgt, lvl, hue, bass, spin }) {
    const cx = w / 2, cy = hgt / 2, r0 = Math.min(w, hgt) * (0.17 + bass * 0.04), len = Math.min(w, hgt) * 0.26;
    g.lineCap = "round"; g.lineWidth = Math.max(2, (2 * Math.PI * r0) / BARS * 0.55);
    for (let i = 0; i < BARS; i++) {
      const a = spin + (i / BARS) * Math.PI * 2, l = 3 + lvl[i] ** 1.3 * len;
      g.strokeStyle = `hsl(${hue + i * 2.2},75%,${52 + lvl[i] * 20}%)`;
      g.beginPath(); g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0); g.lineTo(cx + Math.cos(a) * (r0 + l), cy + Math.sin(a) * (r0 + l)); g.stroke();
    }
    g.beginPath(); g.arc(cx, cy, r0 * 0.85, 0, Math.PI * 2); g.fillStyle = `hsla(${hue},80%,55%,${0.1 + bass * 0.35})`; g.fill();
  },
  // Eight rings, one per slice of the spectrum (bass in the middle), swelling and fading with their level.
  rings({ g, w, hgt, lvl, hue, spin }) {
    const cx = w / 2, cy = hgt / 2, R = Math.min(w, hgt) * 0.45, per = BARS / 8;
    for (let k = 0; k < 8; k++) {
      let v = 0; for (let i = k * per; i < (k + 1) * per; i++) v += lvl[i]; v /= per;
      const r = R * (0.15 + k * 0.1) * (1 + v * 0.18);
      g.beginPath(); g.arc(cx, cy, r, spin * (k % 2 ? 1 : -1), spin * (k % 2 ? 1 : -1) + Math.PI * (1.2 + v * 0.8));
      g.lineWidth = 3 + v * 14; g.lineCap = "round"; g.strokeStyle = `hsla(${hue + k * 22},80%,${50 + v * 20}%,${0.35 + v * 0.6})`; g.stroke();
    }
  },
  // Fly through a starfield; the bass sets the speed and the treble the colour, stars streak as they near.
  stars({ g, w, hgt, bass, hue, S, treble }) {
    const st = S.stars ??= Array.from({ length: 260 }, () => ({ x: Math.random() * 2 - 1, y: Math.random() * 2 - 1, z: Math.random() }));
    const cx = w / 2, cy = hgt / 2, k = Math.max(w, hgt) * 0.5, speed = calm ? 0.002 : 0.003 + bass * 0.03;
    g.lineCap = "round";
    for (const s of st) {
      const px = cx + (s.x / (s.z + 0.02)) * k * 0.12, py = cy + (s.y / (s.z + 0.02)) * k * 0.12;
      s.z -= speed;
      if (s.z <= 0.01 || px < -50 || px > w + 50 || py < -50 || py > hgt + 50) { s.x = Math.random() * 2 - 1; s.y = Math.random() * 2 - 1; s.z = 1; continue; }
      const nx = cx + (s.x / (s.z + 0.02)) * k * 0.12, ny = cy + (s.y / (s.z + 0.02)) * k * 0.12, near = 1 - s.z;
      g.strokeStyle = `hsla(${210 + treble * 120 - near * 30},80%,${70 + near * 25}%,${0.25 + near * 0.75})`;
      g.lineWidth = 0.5 + near * 2.5; g.beginPath(); g.moveTo(px, py); g.lineTo(nx, ny); g.stroke();
    }
  },
  // A spiral galaxy that turns slowly: each radius is lit by its own slice of the spectrum (bass at the core, treble at the rim).
  galaxy({ g, w, hgt, lvl, bass, hue, spin, S }) {
    const P = S.galaxy ??= Array.from({ length: 700 }, (_, i) => ({ r: Math.sqrt(Math.random()), arm: i % 3, jit: (Math.random() - 0.5) * 0.5, sz: 0.6 + Math.random() * 1.6 }));
    const cx = w / 2, cy = hgt / 2, R = Math.min(w, hgt) * 0.46;
    g.globalCompositeOperation = "lighter";
    const core = g.createRadialGradient(cx, cy, 0, cx, cy, R * (0.25 + bass * 0.2));
    core.addColorStop(0, `hsla(${40 - bass * 20},90%,75%,${0.5 + bass * 0.4})`); core.addColorStop(1, "transparent");
    g.fillStyle = core; g.fillRect(0, 0, w, hgt);
    for (const p of P) {
      const v = lvl[Math.min(BARS - 1, Math.floor(p.r * 40))], a = spin * 0.6 / (0.25 + p.r) + p.arm * 2.0944 + p.r * 5 + p.jit;
      const x = cx + Math.cos(a) * p.r * R, y = cy + Math.sin(a) * p.r * R * 0.62; // tilted disc
      g.fillStyle = `hsla(${210 + p.r * 90 - v * 40},85%,${60 + v * 30}%,${0.25 + v * 0.7})`;
      g.beginPath(); g.arc(x, y, p.sz * (1 + v * 1.8), 0, 6.2832); g.fill();
    }
    g.globalCompositeOperation = "source-over";
  },
  // Cozy cabin: a night cabin whose window shows a candlelit dinner, chimney smoke that thickens with the bass, a river that ripples with the spectrum and fireflies.
  cozy({ g, w, hgt, lvl, bass, treble, S, now }) {
    const m = Math.min(w, hgt), R = Math.random, ground = hgt * 0.66, riverTop = hgt * 0.76, riverH = hgt - riverTop;
    const sky = g.createLinearGradient(0, 0, 0, ground); sky.addColorStop(0, "#070b1f"); sky.addColorStop(1, "#22345a"); g.fillStyle = sky; g.fillRect(0, 0, w, hgt);
    S.cs ??= Array.from({ length: 70 }, () => ({ x: R(), y: R() * 0.5, f: 1 + R() * 3, ph: R() * 6.28 }));
    for (const s of S.cs) { g.fillStyle = `rgba(255,250,235,${0.3 + 0.4 * Math.abs(Math.sin(now * s.f * 0.5 + s.ph))})`; g.fillRect(s.x * w, s.y * hgt, 1.6, 1.6); }
    const mx = w * 0.8, my = hgt * 0.17, mr = m * 0.05, halo = g.createRadialGradient(mx, my, mr * 0.5, mx, my, mr * 4); halo.addColorStop(0, "rgba(255,245,210,.4)"); halo.addColorStop(1, "transparent");
    g.fillStyle = halo; g.fillRect(0, 0, w, hgt); g.fillStyle = "#fff6d6"; g.beginPath(); g.arc(mx, my, mr, 0, 6.2832); g.fill();
    g.fillStyle = "#101a33"; g.beginPath(); g.moveTo(0, ground); for (let x = 0; x <= w; x += 14) g.lineTo(x, ground - m * 0.12 - Math.sin(x / w * 4 + 0.5) * m * 0.06 - Math.sin(x / w * 11) * m * 0.015); g.lineTo(w, ground); g.fill();
    g.fillStyle = "#0a1020"; g.fillRect(0, ground - 2, w, riverTop - ground + 4);
    // cabin
    const bx = w * 0.32, cw = m * 0.46, ch = m * 0.24, by = ground + (riverTop - ground) * 0.5, wx = bx + cw * 0.14, wy = by - ch * 0.78, ww = cw * 0.34, wh = ch * 0.5;
    const flick = 0.85 + 0.15 * Math.sin(now * 13) * (0.5 + treble) + bass * 0.2;
    const lg = g.createRadialGradient(wx + ww / 2, wy + wh / 2, 0, wx + ww / 2, wy + wh / 2, m * 0.5); lg.addColorStop(0, `rgba(255,170,60,${0.28 * flick})`); lg.addColorStop(1, "transparent"); g.fillStyle = lg; g.fillRect(0, 0, w, hgt);
    g.fillStyle = "#3a2214"; g.fillRect(bx, by - ch, cw, ch);
    g.strokeStyle = "rgba(0,0,0,.35)"; g.lineWidth = 1; for (let k = 1; k < 6; k++) { g.beginPath(); g.moveTo(bx, by - ch + k * ch / 6); g.lineTo(bx + cw, by - ch + k * ch / 6); g.stroke(); }
    const chx = bx + cw * 0.74; g.fillStyle = "#4a3a36"; g.fillRect(chx, by - ch - ch * 0.75, cw * 0.1, ch * 0.75);
    g.fillStyle = "#25140c"; g.beginPath(); g.moveTo(bx - cw * 0.08, by - ch); g.lineTo(bx + cw * 0.5, by - ch - ch * 0.8); g.lineTo(bx + cw * 1.08, by - ch); g.closePath(); g.fill();
    g.fillStyle = "#3a2e2b"; g.fillRect(chx - 3, by - ch - ch * 0.8, cw * 0.1 + 6, 5);
    g.fillStyle = `rgba(255,${170 + bass * 40},70,${flick})`; g.fillRect(wx, wy, ww, wh); // window: warm dinner scene
    g.fillStyle = "#6b3f1e"; g.fillRect(wx, wy + wh * 0.68, ww, wh * 0.06); // table
    g.fillStyle = "#fff4e0"; for (const dx of [0.2, 0.8]) { g.beginPath(); g.ellipse(wx + ww * dx, wy + wh * 0.66, ww * 0.12, wh * 0.04, 0, 0, 6.2832); g.fill(); }
    g.fillStyle = "#3a1c0c"; for (const dx of [0.12, 0.88]) { g.beginPath(); g.arc(wx + ww * dx, wy + wh * 0.4, ww * 0.09, 0, 6.2832); g.fill(); g.fillRect(wx + ww * dx - ww * 0.08, wy + wh * 0.48, ww * 0.16, wh * 0.2); }
    const cfl = wh * 0.11 * (1 + 0.3 * Math.sin(now * 15) + treble); g.fillStyle = "#fff"; g.fillRect(wx + ww * 0.48, wy + wh * 0.5, ww * 0.04, wh * 0.18); g.fillStyle = "#ffe08a"; g.beginPath(); g.ellipse(wx + ww / 2, wy + wh * 0.46, ww * 0.03, cfl * 0.7, 0, 0, 6.2832); g.fill();
    g.fillStyle = "#1a0f08"; g.fillRect(wx + ww / 2 - 1, wy, 2, wh); g.fillRect(wx, wy + wh / 2, ww, 2); g.strokeStyle = "#1a0f08"; g.lineWidth = 3; g.strokeRect(wx, wy, ww, wh);
    g.fillStyle = "#24140b"; g.fillRect(bx + cw * 0.62, by - ch * 0.62, cw * 0.16, ch * 0.62); g.fillStyle = `rgba(255,180,80,${0.2 * flick})`; g.fillRect(bx + cw * 0.62, by - ch * 0.62, cw * 0.16, ch * 0.62);
    // chimney smoke
    const sm = S.sm ??= []; if (now - (S.lastSm || 0) > (calm ? 0.4 : 0.14 - bass * 0.08)) { sm.push({ x: chx + cw * 0.05, y: by - ch - ch * 0.8, r: m * 0.012, l: 1, d: R() * 2 - 1 }); S.lastSm = now; }
    for (let i = sm.length - 1; i >= 0; i--) { const p = sm[i]; p.y -= m * (0.0012 + bass * 0.004); p.x += Math.sin(now + p.d * 3) * 0.4 + 0.5; p.r += m * 0.0004; p.l -= 0.006; if (p.l <= 0) { sm.splice(i, 1); continue; } g.fillStyle = `rgba(205,210,225,${p.l * 0.22})`; g.beginPath(); g.arc(p.x, p.y, p.r, 0, 6.2832); g.fill(); }
    // pines
    g.fillStyle = "#050a14"; for (const [tx, ts] of [[0.06, 1], [0.13, 0.7], [0.88, 0.9], [0.95, 1.1]]) { const x = tx * w, th = m * 0.3 * ts; for (let k = 0; k < 3; k++) { const y0 = ground + 8 - th + k * th * 0.28, hw = th * (0.14 + 0.08 * k); g.beginPath(); g.moveTo(x, y0); g.lineTo(x + hw, y0 + th * 0.36); g.lineTo(x - hw, y0 + th * 0.36); g.fill(); } g.fillRect(x - 3, ground, 6, 14); }
    // river
    const rv = g.createLinearGradient(0, riverTop, 0, hgt); rv.addColorStop(0, "#0b1a33"); rv.addColorStop(1, "#16385a"); g.fillStyle = rv; g.fillRect(0, riverTop, w, riverH);
    for (let k = 0; k < 11; k++) { const y = riverTop + riverH * (k / 11) ** 1.4 + 4, a = Math.max(0, 0.38 - k * 0.025); g.fillStyle = `rgba(255,170,70,${a * flick})`; g.fillRect(wx + ww / 2 + Math.sin(now * 2 + k) * (4 + k * 3) - ww * 0.4, y, ww * 0.8 * (1 - k * 0.04), 3); g.fillStyle = `rgba(255,246,214,${a * 0.8})`; g.fillRect(mx + Math.sin(now * 1.6 + k) * (3 + k * 2) - mr, y, mr * 2, 2); }
    g.lineWidth = 1.5; for (let j = 0; j < 14; j++) {
      const y = riverTop + riverH * (j / 14) ** 1.5 + 6, amp = 1.5 + lvl[(j * 4) % BARS] * 7 * (1 + j * 0.15);
      g.strokeStyle = `rgba(190,215,255,${0.1 + lvl[(j * 4) % BARS] * 0.35})`; g.beginPath();
      for (let x = 0; x <= w; x += 10) { const yy = y + Math.sin(x * 0.02 - now * (1 + j * 0.12) * (calm ? 0.3 : 1) + j) * amp; x ? g.lineTo(x, yy) : g.moveTo(x, yy); } g.stroke();
    }
    // fireflies
    S.ff ??= Array.from({ length: 14 }, () => ({ x: R(), y: 0.55 + R() * 0.3, ph: R() * 6.28, f: 0.4 + R() }));
    for (const f of S.ff) {
      const x = f.x * w + Math.sin(now * f.f + f.ph) * 24, y = f.y * hgt + Math.cos(now * f.f * 0.8 + f.ph) * 12, a = Math.max(0, Math.sin(now * 1.5 + f.ph)) * (0.5 + treble), gl = g.createRadialGradient(x, y, 0, x, y, 12);
      gl.addColorStop(0, `rgba(220,255,120,${a})`); gl.addColorStop(1, "transparent"); g.fillStyle = gl; g.fillRect(x - 12, y - 12, 24, 24);
    }
  },
  // Birthday: rising balloons that swell with the spectrum, falling confetti, a cake with flickering candles and a greeting.
  birthday({ g, w, hgt, lvl, bass, treble, hue, S, now }) {
    const m = Math.min(w, hgt), cx = w / 2, floor = hgt * 0.95, R = Math.random;
    const bg = g.createLinearGradient(0, 0, 0, hgt); bg.addColorStop(0, "#1a0b33"); bg.addColorStop(1, `hsl(${300 + bass * 30},55%,${20 + bass * 10}%)`); g.fillStyle = bg; g.fillRect(0, 0, w, hgt);
    S.cf ??= Array.from({ length: 140 }, () => ({ x: R(), y: R(), v: 0.002 + R() * 0.004, h: R() * 360, r: R() * 6.28 }));
    for (const c of S.cf) {
      c.y += c.v * (calm ? 0.3 : 1 + bass * 3); c.r += 0.08; if (c.y > 1.05) { c.y = -0.05; c.x = R(); }
      g.save(); g.translate(c.x * w, c.y * hgt); g.rotate(c.r); g.fillStyle = `hsl(${c.h},85%,60%)`; g.fillRect(-4, -2, 8, 4); g.restore();
    }
    S.bal ??= Array.from({ length: 18 }, () => ({ x: R(), y: R() * 1.3, s: 0.7 + R() * 0.6, h: R() * 360, ph: R() * 6.28 }));
    S.bal.forEach((b, i) => {
      b.y -= (calm ? 0.0003 : 0.0012 * (1 + bass * 4)) * b.s; if (b.y < -0.2) { b.y = 1.2; b.x = R(); }
      const x = b.x * w + Math.sin(now + b.ph) * 18, y = b.y * hgt, r = m * 0.05 * b.s * (1 + lvl[(i * 3) % BARS] * 0.4);
      g.strokeStyle = "rgba(255,255,255,.35)"; g.lineWidth = 1; g.beginPath(); g.moveTo(x, y + r * 1.2); g.quadraticCurveTo(x + 8, y + r * 2.2, x, y + r * 3.2); g.stroke();
      g.fillStyle = `hsl(${b.h},80%,58%)`; g.beginPath(); g.ellipse(x, y, r, r * 1.2, 0, 0, 6.2832); g.fill();
      g.fillStyle = "rgba(255,255,255,.35)"; g.beginPath(); g.ellipse(x - r * 0.35, y - r * 0.4, r * 0.2, r * 0.32, -0.5, 0, 6.2832); g.fill();
    });
    g.fillStyle = "#f48fb1"; g.fillRect(cx - m * 0.3, floor - m * 0.12, m * 0.6, m * 0.12);
    g.fillStyle = "#fff4f8"; g.fillRect(cx - m * 0.3, floor - m * 0.12, m * 0.6, m * 0.025); g.fillRect(cx - m * 0.2, floor - m * 0.22, m * 0.4, m * 0.1);
    g.fillStyle = "#f8bbd0"; g.fillRect(cx - m * 0.2, floor - m * 0.22, m * 0.4, m * 0.02);
    for (let i = 0; i < 5; i++) {
      const x = cx - m * 0.16 + i * m * 0.08, top = floor - m * 0.28;
      g.fillStyle = `hsl(${i * 70},80%,65%)`; g.fillRect(x - 3, top, 6, m * 0.06);
      const fl = m * 0.035 * (1 + treble * 1.5 + 0.25 * Math.sin(now * 14 + i * 2)), halo = g.createRadialGradient(x, top - fl * 0.4, 0, x, top - fl * 0.4, fl * 2.2);
      halo.addColorStop(0, "rgba(255,200,80,.5)"); halo.addColorStop(1, "transparent"); g.fillStyle = halo; g.fillRect(x - fl * 2.2, top - fl * 2.6, fl * 4.4, fl * 4.4);
      g.fillStyle = "#ffd54f"; g.beginPath(); g.ellipse(x, top - fl * 0.5, fl * 0.35, fl * 0.7, 0, 0, 6.2832); g.fill();
    }
    g.font = `bold ${m * 0.09}px system-ui, sans-serif`; g.textAlign = "center"; g.fillStyle = `hsl(${(now * 40) % 360},90%,75%)`; g.fillText("Happy Birthday!", cx, hgt * 0.14 + bass * 6);
  },
  // Christmas: snowfall, a tree whose lights follow the spectrum, a star that pulses with the bass, presents and snowy ground.
  christmas({ g, w, hgt, lvl, bass, S, now }) {
    const m = Math.min(w, hgt), cx = w / 2, R = Math.random, base = hgt * 0.9, th = m * 0.72, top = base - th;
    const bg = g.createLinearGradient(0, 0, 0, hgt); bg.addColorStop(0, "#050d24"); bg.addColorStop(1, "#143a63"); g.fillStyle = bg; g.fillRect(0, 0, w, hgt);
    S.snow ??= Array.from({ length: 220 }, () => ({ x: R(), y: R(), v: 0.001 + R() * 0.003, r: 1 + R() * 2.5, ph: R() * 6.28 }));
    g.fillStyle = "rgba(255,255,255,.85)";
    for (const s of S.snow) { s.y += s.v * (calm ? 0.4 : 1 + bass * 3); if (s.y > 1.02) { s.y = -0.02; s.x = R(); } g.beginPath(); g.arc(s.x * w + Math.sin(now + s.ph) * 12, s.y * hgt, s.r, 0, 6.2832); g.fill(); }
    g.fillStyle = "#f2f6ff"; g.beginPath(); g.ellipse(cx, hgt * 1.02, w * 0.7, hgt * 0.14, 0, 0, 6.2832); g.fill();
    g.fillStyle = "#4a2c14"; g.fillRect(cx - th * 0.05, base - th * 0.1, th * 0.1, th * 0.1);
    for (let k = 0; k < 3; k++) {
      const t0 = top + k * th * 0.26, t1 = t0 + th * 0.42, hw = th * (0.22 + 0.11 * k);
      g.fillStyle = `hsl(145,${60 - k * 4}%,${20 + k * 3}%)`; g.beginPath(); g.moveTo(cx, t0); g.lineTo(cx + hw, t1); g.lineTo(cx - hw, t1); g.closePath(); g.fill();
    }
    for (let n = 0; n < 32; n++) {
      const yy = top + th * 0.1 + (n / 32) * th * 0.8, hw = (yy - top) * 0.4, x = cx + Math.sin(n * 2.4) * hw * 0.85, v = lvl[(n * 2) % BARS], on = 0.35 + 0.65 * Math.max(v * 1.6, 0.5 + 0.5 * Math.sin(now * 3 + n));
      g.fillStyle = `hsla(${(n * 47) % 360},95%,65%,${Math.min(1, on)})`; g.shadowColor = `hsl(${(n * 47) % 360},100%,60%)`; g.shadowBlur = 6 + v * 14; g.beginPath(); g.arc(x, yy, m * 0.011 * (1 + v * 1.5), 0, 6.2832); g.fill();
    }
    const sr = m * 0.045 * (1 + bass * 0.7); g.shadowColor = "#ffd54f"; g.shadowBlur = 20 + bass * 30; g.fillStyle = "#ffe066"; g.beginPath();
    for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, r = i % 2 ? sr * 0.45 : sr; g[i ? "lineTo" : "moveTo"](cx + Math.cos(a) * r, top + Math.sin(a) * r); }
    g.closePath(); g.fill(); g.shadowBlur = 0;
    [[-0.34, "#c62828", "#ffd54f"], [0.26, "#1565c0", "#fff"], [0.4, "#2e7d32", "#ffcdd2"]].forEach(([dx, c, rb], i) => {
      const s = m * (0.09 - i * 0.012), x = cx + dx * m; g.fillStyle = c; g.fillRect(x, base - s * 0.8, s, s * 0.8); g.fillStyle = rb; g.fillRect(x + s * 0.43, base - s * 0.8, s * 0.14, s * 0.8); g.fillRect(x, base - s * 0.45, s, s * 0.12);
    });
  },
  // Halloween: a glowing jack-o'-lantern whose flame flickers with the bass, bats, a big moon and dead trees.
  halloween({ g, w, hgt, lvl, bass, treble, S, now }) {
    const m = Math.min(w, hgt), cx = w / 2, R = Math.random, base = hgt * 0.9;
    const bg = g.createLinearGradient(0, 0, 0, hgt); bg.addColorStop(0, "#0d0318"); bg.addColorStop(1, "#4a1c06"); g.fillStyle = bg; g.fillRect(0, 0, w, hgt);
    const mx = w * 0.2, my = hgt * 0.22, mr = m * 0.12, halo = g.createRadialGradient(mx, my, mr * 0.5, mx, my, mr * 3); halo.addColorStop(0, "rgba(255,170,60,.4)"); halo.addColorStop(1, "transparent"); g.fillStyle = halo; g.fillRect(0, 0, w, hgt);
    g.fillStyle = "#ffb74d"; g.beginPath(); g.arc(mx, my, mr, 0, 6.2832); g.fill();
    S.bats ??= Array.from({ length: 10 }, () => ({ x: R(), y: 0.1 + R() * 0.45, s: 0.6 + R() * 0.8, v: 0.0008 + R() * 0.0012, ph: R() * 6.28 }));
    g.fillStyle = "#06020c";
    for (const b of S.bats) {
      b.x += b.v * (calm ? 0.3 : 1 + bass * 2.5); if (b.x > 1.1) { b.x = -0.1; b.y = 0.1 + R() * 0.45; }
      const x = b.x * w, y = b.y * hgt + Math.sin(now * 2 + b.ph) * 14, f = Math.sin(now * 11 + b.ph) * 0.8, s = m * 0.04 * b.s;
      g.beginPath(); g.ellipse(x, y, s * 0.35, s * 0.5, 0, 0, 6.2832); g.fill();
      for (const d of [-1, 1]) { g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + d * s, y - s * (0.9 + f), x + d * s * 2, y - s * 0.2 * f + s * 0.3); g.quadraticCurveTo(x + d * s, y + s * 0.2, x, y + s * 0.3); g.fill(); }
    }
    g.fillStyle = "#04010a"; g.beginPath(); g.moveTo(0, hgt);
    for (let x = 0; x <= w; x += 12) g.lineTo(x, base + m * 0.03 - Math.sin(x / w * 6 + 1) * hgt * 0.03);
    g.lineTo(w, hgt); g.closePath(); g.fill();
    for (const [tx, d] of [[0.08, 1], [0.93, -1]]) { g.strokeStyle = "#04010a"; g.lineWidth = 8; g.beginPath(); g.moveTo(tx * w, base); g.lineTo(tx * w + d * 10, base - m * 0.4); g.stroke(); g.lineWidth = 4; for (const [a, b] of [[0.15, 0.1], [0.28, -0.12], [0.36, 0.1]]) { g.beginPath(); g.moveTo(tx * w + d * 8, base - m * a * 1.2); g.lineTo(tx * w + d * 8 + (b * 2) * m * 0.5, base - m * a * 1.2 - m * 0.12); g.stroke(); } }
    const pr = m * 0.2, py = base - pr * 0.55, flick = 0.65 + bass * 0.35 + 0.08 * Math.sin(now * 17);
    const gl = g.createRadialGradient(cx, py, pr * 0.2, cx, py, pr * 2.4); gl.addColorStop(0, `rgba(255,150,30,${0.5 * flick})`); gl.addColorStop(1, "transparent"); g.fillStyle = gl; g.fillRect(0, 0, w, hgt);
    g.fillStyle = "#e65100"; for (const dx of [-0.45, 0.45]) { g.beginPath(); g.ellipse(cx + dx * pr, py, pr * 0.6, pr * 0.85, 0, 0, 6.2832); g.fill(); }
    g.fillStyle = "#ef6c00"; g.beginPath(); g.ellipse(cx, py, pr * 0.7, pr * 0.9, 0, 0, 6.2832); g.fill();
    g.fillStyle = "#2e4a1a"; g.fillRect(cx - pr * 0.08, py - pr * 1.05, pr * 0.16, pr * 0.25);
    g.fillStyle = `rgba(255,214,70,${flick})`; g.shadowColor = "#ffb300"; g.shadowBlur = 20 + bass * 30;
    for (const d of [-1, 1]) { g.beginPath(); g.moveTo(cx + d * pr * 0.45, py - pr * 0.15); g.lineTo(cx + d * pr * 0.15, py - pr * 0.15); g.lineTo(cx + d * pr * 0.3, py - pr * 0.45); g.closePath(); g.fill(); }
    g.beginPath(); g.moveTo(cx - pr * 0.5, py + pr * 0.2);
    for (let i = 0; i <= 8; i++) g.lineTo(cx - pr * 0.5 + i * pr * 0.125, py + pr * (i % 2 ? 0.2 : 0.2 + 0.2 + treble * 0.4));
    g.closePath(); g.fill(); g.shadowBlur = 0;
  },
  // New Year: rockets launch on the beat and burst into sparks that fall under gravity, over a dark skyline.
  fireworks({ g, w, hgt, lvl, bass, hue, S, now }) {
    const R = Math.random, F = S.fw ??= { rk: [], pt: [], last: 0 };
    g.fillStyle = "#02030a"; g.fillRect(0, 0, w, hgt);
    if (!calm && now - F.last > 0.5 && (bass > (S.prevBass || 0) + 0.1 || now - F.last > 2)) { F.rk.push({ x: w * (0.15 + R() * 0.7), y: hgt, vy: -hgt * (0.012 + R() * 0.004), ty: hgt * (0.15 + R() * 0.3), h: R() * 360 }); F.last = now; }
    S.prevBass = bass * 0.5 + (S.prevBass || 0) * 0.5;
    g.globalCompositeOperation = "lighter";
    F.rk = F.rk.filter((r) => {
      r.y += r.vy; g.fillStyle = `hsl(${r.h},90%,75%)`; g.beginPath(); g.arc(r.x, r.y, 2.5, 0, 6.2832); g.fill();
      if (r.y > r.ty) return true;
      const n = 50 + Math.round(bass * 70); for (let i = 0; i < n; i++) { const a = R() * 6.2832, sp = (0.3 + R()) * hgt * (0.004 + bass * 0.004); F.pt.push({ x: r.x, y: r.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, h: r.h + R() * 40, l: 1 }); }
      return false;
    });
    F.pt = F.pt.filter((p) => {
      p.x += p.vx; p.y += p.vy; p.vy += hgt * 0.00006; p.vx *= 0.985; p.l -= 0.012;
      if (p.l <= 0) return false; g.fillStyle = `hsla(${p.h},95%,${55 + p.l * 20}%,${p.l})`; g.beginPath(); g.arc(p.x, p.y, 1 + p.l * 2, 0, 6.2832); g.fill(); return true;
    });
    if (F.pt.length > 1800) F.pt.splice(0, F.pt.length - 1800);
    g.globalCompositeOperation = "source-over";
    g.fillStyle = "#010208"; for (let i = 0; i < 28; i++) { const bw = w / 28, bh = hgt * (0.06 + 0.08 * Math.abs(Math.sin(i * 12.9))) * (1 + lvl[i] * 0.3); g.fillRect(i * bw, hgt - bh, bw - 2, bh); }
    g.font = `${Math.min(w, hgt) * 0.05}px system-ui, sans-serif`; g.textAlign = "center"; g.fillStyle = "rgba(255,230,160,.6)"; g.fillText("Happy New Year", w / 2, hgt * 0.1);
  },
  // Valentine: a big heart that beats with the bass among hearts drifting up, sized by the spectrum.
  hearts({ g, w, hgt, lvl, bass, S, now }) {
    const m = Math.min(w, hgt), R = Math.random;
    const bg = g.createLinearGradient(0, 0, 0, hgt); bg.addColorStop(0, "#2b0518"); bg.addColorStop(1, `hsl(335,70%,${18 + bass * 12}%)`); g.fillStyle = bg; g.fillRect(0, 0, w, hgt);
    const heart = (x, y, s) => { g.beginPath(); g.moveTo(x, y + s * 0.35); g.bezierCurveTo(x - s * 1.1, y - s * 0.4, x - s * 0.5, y - s * 1.1, x, y - s * 0.45); g.bezierCurveTo(x + s * 0.5, y - s * 1.1, x + s * 1.1, y - s * 0.4, x, y + s * 0.35); g.fill(); };
    S.hr ??= Array.from({ length: 40 }, () => ({ x: R(), y: R() * 1.2, s: 0.5 + R(), v: 0.0008 + R() * 0.0018, ph: R() * 6.28, h: 340 + R() * 30 }));
    S.hr.forEach((p, i) => {
      p.y -= p.v * (calm ? 0.3 : 1 + bass * 3); if (p.y < -0.1) { p.y = 1.1; p.x = R(); }
      g.fillStyle = `hsla(${p.h},85%,${55 + lvl[i % BARS] * 20}%,.75)`; heart(p.x * w + Math.sin(now + p.ph) * 16, p.y * hgt, m * 0.03 * p.s * (1 + lvl[i % BARS] * 0.8));
    });
    const k = 1 + bass * 0.35 + (calm ? 0 : 0.04 * Math.sin(now * 5));
    g.shadowColor = "#ff2d6f"; g.shadowBlur = 30 + bass * 50; g.fillStyle = "#e91e63"; heart(w / 2, hgt * 0.5, m * 0.3 * k); g.shadowBlur = 0;
    g.fillStyle = "rgba(255,255,255,.25)"; g.beginPath(); g.ellipse(w / 2 - m * 0.12 * k, hgt * 0.5 - m * 0.15 * k, m * 0.035 * k, m * 0.06 * k, -0.6, 0, 6.2832); g.fill();
  },
  // A neon stick-figure dancing under a spotlight: bass bounces the hips and drives the step, mids throw the arms up, treble flicks the forearms.
  dancer({ g, w, hgt, lvl, bass, treble, hue, S, now }) {
    const u = Math.min(w, hgt) * 0.1, cx = w / 2, floor = hgt * 0.84;
    const mid = lvl.slice(12, 36).reduce((a, b) => a + b, 0) / 24;
    S.ph = (S.ph || 0) + (calm ? 0.02 : 0.06 + bass * 0.12);
    const ph = S.ph, lit = 0.12 + bass * 0.22;
    g.fillStyle = "#07040f"; g.fillRect(0, 0, w, hgt);
    const cone = g.createLinearGradient(0, 0, 0, floor); cone.addColorStop(0, `hsla(${hue + 200},80%,70%,${lit + 0.1})`); cone.addColorStop(1, `hsla(${hue + 200},80%,60%,${lit * 0.4})`);
    g.fillStyle = cone; g.beginPath(); g.moveTo(cx - u * 0.4, 0); g.lineTo(cx + u * 0.4, 0); g.lineTo(cx + u * 4.2, floor); g.lineTo(cx - u * 4.2, floor); g.closePath(); g.fill();
    // floor: pulsing ring plus a little equaliser strip
    g.strokeStyle = `hsla(${hue + 200},80%,65%,${0.35 + bass * 0.4})`; g.lineWidth = 3; g.beginPath(); g.ellipse(cx, floor, u * (3 + bass * 1.5), u * (0.7 + bass * 0.3), 0, 0, 6.2832); g.stroke();
    const bw = w / BARS;
    for (let i = 0; i < BARS; i++) { g.fillStyle = `hsla(${hue + i * 2},70%,55%,.5)`; const bh = 2 + lvl[i] * hgt * 0.12; g.fillRect(i * bw + 1, hgt - bh, bw - 2, bh); }
    const bounce = Math.abs(Math.sin(ph)) * u * (0.15 + bass * 0.5), sway = Math.sin(ph * 0.5), lean = sway * 0.15;
    const hx = cx + sway * u * 0.6, hy = floor - u * 2.7 - bounce;
    const sx = hx + Math.sin(lean) * u * 1.7, sy = hy - Math.cos(lean) * u * 1.7; // shoulders
    const P = Math.PI, limb = (pts) => { g.beginPath(); g.moveTo(pts[0][0], pts[0][1]); for (const p of pts.slice(1)) g.lineTo(p[0], p[1]); g.stroke(); };
    g.lineCap = g.lineJoin = "round"; g.lineWidth = u * 0.26; g.strokeStyle = `hsl(${hue + 20},95%,68%)`; g.shadowColor = `hsl(${hue},100%,55%)`; g.shadowBlur = 18 + bass * 24;
    for (const s of [-1, 1]) {
      const a = s * 0.38 + Math.sin(ph + (s > 0 ? 0 : P)) * (0.15 + bass * 0.5), kx = hx + Math.sin(a) * u * 1.4, ky = hy + Math.cos(a) * u * 1.4;
      const b = a * 0.3 - Math.max(0, Math.sin(ph + (s > 0 ? 0 : P))) * (0.4 + bass), fx = kx + Math.sin(b) * u * 1.4, fy = Math.min(floor, ky + Math.cos(b) * u * 1.4);
      limb([[hx, hy], [kx, ky], [fx, fy]]);
      const ua = P * 0.55 + Math.sin(ph + (s > 0 ? 0 : 1.6)) * 0.5 + mid * 1.4, ex = sx + s * Math.sin(ua) * u * 1.1, ey = sy - Math.cos(ua) * u * 1.1;
      const fa = ua + Math.sin(ph * 2 + s) * (0.3 + treble * 2), px = ex + s * Math.sin(fa) * u, py = ey - Math.cos(fa) * u;
      limb([[sx, sy], [ex, ey], [px, py]]);
    }
    limb([[hx, hy], [sx, sy]]);
    const nx = sx + Math.sin(lean + Math.sin(ph) * 0.12) * u * 0.55, ny = sy - u * 0.5;
    g.beginPath(); g.arc(nx, ny, u * 0.38, 0, 6.2832); g.fillStyle = `hsl(${hue + 20},95%,75%)`; g.fill();
    g.shadowBlur = 0;
  },
  // A night sky: stars twinkle with the treble, a shooting star streaks across on a strong beat, a moon and dark hills below.
  night({ g, w, hgt, lvl, bass, treble, S, now }) {
    const st = S.night ??= Array.from({ length: 170 }, () => ({ x: Math.random(), y: Math.random() * 0.75, f: 1 + Math.random() * 3, ph: Math.random() * 6.28, sz: 0.5 + Math.random() * 1.4 }));
    g.fillStyle = "#0b1030"; g.fillRect(0, 0, w, hgt);
    const sky = g.createLinearGradient(0, 0, 0, hgt); sky.addColorStop(0, "#05071a"); sky.addColorStop(1, `hsl(${255 + bass * 40},55%,${14 + bass * 12}%)`);
    g.fillStyle = sky; g.fillRect(0, 0, w, hgt);
    for (const s of st) {
      const tw = calm ? 0.7 : 0.55 + 0.45 * Math.sin(now * s.f + s.ph) * (0.5 + treble);
      g.fillStyle = `rgba(255,250,235,${Math.max(0.15, tw)})`; g.beginPath(); g.arc(s.x * w, s.y * hgt, s.sz * (1 + treble * 0.8), 0, 6.2832); g.fill();
    }
    const mx = w * 0.82, my = hgt * 0.2, mr = Math.min(w, hgt) * 0.07, halo = g.createRadialGradient(mx, my, mr * 0.6, mx, my, mr * (2.4 + bass * 1.5));
    halo.addColorStop(0, "rgba(255,245,200,.35)"); halo.addColorStop(1, "transparent"); g.fillStyle = halo; g.fillRect(0, 0, w, hgt);
    g.fillStyle = "#fff6d6"; g.beginPath(); g.arc(mx, my, mr, 0, 6.2832); g.fill();
    g.fillStyle = "#0a0f2c"; g.beginPath(); g.arc(mx + mr * 0.38, my - mr * 0.1, mr * 0.9, 0, 6.2832); g.fill(); // crescent
    if (!calm && bass > S.prevBass + 0.12 && now - (S.lastShot || 0) > 0.7) { S.shots = (S.shots || []).concat({ x: Math.random() * w * 0.7, y: Math.random() * hgt * 0.35, life: 1 }); S.lastShot = now; }
    S.prevBass = bass * 0.5 + (S.prevBass || 0) * 0.5;
    S.shots = (S.shots || []).filter((s) => s.life > 0);
    for (const s of S.shots) {
      const len = Math.min(w, hgt) * 0.18 * s.life, x = s.x + (1 - s.life) * w * 0.35, y = s.y + (1 - s.life) * hgt * 0.2;
      const tr = g.createLinearGradient(x, y, x - len, y - len * 0.55); tr.addColorStop(0, `rgba(255,255,255,${s.life})`); tr.addColorStop(1, "transparent");
      g.strokeStyle = tr; g.lineWidth = 2; g.beginPath(); g.moveTo(x, y); g.lineTo(x - len, y - len * 0.55); g.stroke(); s.life -= 0.02;
    }
    g.fillStyle = "#04060f"; g.beginPath(); g.moveTo(0, hgt);
    for (let x = 0; x <= w; x += 12) g.lineTo(x, hgt * 0.9 - Math.sin(x / w * 5) * hgt * 0.04 - Math.sin(x / w * 13 + 1) * hgt * 0.015);
    g.lineTo(w, hgt); g.closePath(); g.fill();
  },
  // Soft flowing ribbons: low, mid and high bands each drive one.
  aurora({ g, w, hgt, lvl, hue, spin }) {
    const third = Math.floor(BARS / 3);
    g.globalCompositeOperation = "lighter";
    for (let k = 0; k < 3; k++) {
      let v = 0; for (let i = k * third; i < (k + 1) * third; i++) v += lvl[i]; v /= third;
      const base = hgt * (0.7 - k * 0.15), amp = hgt * (0.04 + v * 0.22);
      g.beginPath(); g.moveTo(0, hgt);
      for (let x = 0; x <= w; x += 8) g.lineTo(x, base + Math.sin(x / w * (3 + k * 2) * Math.PI + spin * (2 + k)) * amp + Math.sin(x / w * 9 + spin * 3) * amp * 0.3);
      g.lineTo(w, hgt); g.closePath();
      const gr = g.createLinearGradient(0, base - amp, 0, hgt); gr.addColorStop(0, `hsla(${hue + 120 - k * 70},85%,55%,${0.25 + v * 0.45})`); gr.addColorStop(1, "transparent");
      g.fillStyle = gr; g.fill();
    }
    g.globalCompositeOperation = "source-over";
  },
};

/** Canvas that draws while `active()` is true; returns { canvas, poke } (poke after the audio source or mode changes). */
export function createViz(video, active) {
  const canvas = document.createElement("canvas");
  canvas.className = "viz";
  const g = canvas.getContext("2d");
  let an, bins, wave, peaks = new Float32Array(BARS), raf = 0, glow = 0, edges, spin = 0, t0 = performance.now(), scene = {};

  function ready() {
    if (an) return true;
    an = analyser(video);
    if (!an) return false;
    an.fftSize = 2048; an.smoothingTimeConstant = 0.78;
    bins = new Uint8Array(an.frequencyBinCount); wave = new Uint8Array(an.fftSize);
    // log-spaced band edges, 40 Hz .. 16 kHz
    const hz = an.context.sampleRate / an.fftSize;
    edges = Array.from({ length: BARS + 1 }, (_, i) => Math.max(1, Math.round(40 * (16000 / 40) ** (i / BARS) / hz)));
    return true;
  }

  function frame() {
    raf = 0;
    if (!active() || document.hidden) { canvas.hidden = true; return; }
    canvas.hidden = false;
    const w = canvas.clientWidth, hgt = canvas.clientHeight, dpr = devicePixelRatio || 1;
    if (canvas.width !== w * dpr || canvas.height !== hgt * dpr) { canvas.width = w * dpr; canvas.height = hgt * dpr; }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hgt);
    if (ready()) {
      an.getByteFrequencyData(bins);
      const lvl = [];
      for (let i = 0; i < BARS; i++) {
        let s = 0, n = 0;
        for (let k = edges[i]; k <= Math.max(edges[i], edges[i + 1] - 1); k++) { s += bins[k] || 0; n++; }
        const v = (s / n) / 255;
        lvl.push(v);
        peaks[i] = Math.max(v, peaks[i] - 0.006);
      }
      const bass = (lvl[0] + lvl[1] + lvl[2] + lvl[3]) / 4;
      glow += (bass - glow) * 0.25;
      const hue = 345 - glow * 40; // accent red drifting warm with the bass
      const st = vizStyle() === "auto" ? ((c) => c[Math.floor((performance.now() - t0) / 25000) % c.length])(CYCLE.concat(seasonal())) : vizStyle();
      spin += calm ? 0 : 0.004 + glow * 0.02;
      const treble = lvl.slice(40).reduce((a, b) => a + b, 0) / (BARS - 40);
      const ctxd = { g, w, hgt, lvl, bass: glow, treble, hue, peaks, spin, an, wave, S: scene, now: (performance.now() - t0) / 1000 };
      if (!calm && !SKIP_GLOW.includes(st)) {
        const r = Math.max(w, hgt) * (0.35 + glow * 0.35), gr = g.createRadialGradient(w / 2, hgt * 0.85, 0, w / 2, hgt * 0.85, r);
        gr.addColorStop(0, `hsla(${hue},80%,50%,${0.15 + glow * 0.45})`); gr.addColorStop(1, "transparent");
        g.fillStyle = gr; g.fillRect(0, 0, w, hgt);
      }
      DRAW[st](ctxd);
    }
    raf = requestAnimationFrame(frame);
  }
  const poke = () => { if (!raf) raf = requestAnimationFrame(frame); };
  document.addEventListener("visibilitychange", poke);
  return { canvas, poke };
}
