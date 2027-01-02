// Tiny DOM helpers and shared components. Everything is built with textContent/nodes, never innerHTML with data.
import { captureSession, img, fmtDur, epLabel } from "./api.js";

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat(Infinity).filter((x) => x != null && x !== false).map((x) => (x instanceof Node ? x : document.createTextNode(String(x)))));
  return el;
}

const ICONS = {
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM2 12h20M12 2c-5 5-5 15 0 20 5-5 5-15 0-20Z",
  play: "M8 5v14l11-7z", pause: "M6 5h4v14H6zM14 5h4v14h-4z", back10: "M12 5V1L7 6l5 5V7a6 6 0 11-6 6H4a8 8 0 108-8z",
  fwd10: "M12 5V1l5 5-5 5V7a6 6 0 106 6h2a8 8 0 11-8-8z", vol: "M3 9v6h4l5 5V4L7 9zM16.5 12A4.5 4.5 0 0014 8v8a4.5 4.5 0 002.5-4z",
  mute: "M3 9v6h4l5 5V4L7 9zM19 9l-2-2-2 2-2-2-2 2 2 2-2 2 2 2 2-2 2 2 2-2-2-2z", full: "M5 5h5v2H7v3H5zM14 5h5v5h-2V7h-3zM5 14h2v3h3v2H5zM17 14h2v5h-5v-2h3z",
  gear: "M19.4 13a7.5 7.5 0 000-2l2.1-1.6-2-3.5-2.5 1a7.6 7.6 0 00-1.7-1L15 3h-4l-.4 2.9a7.6 7.6 0 00-1.7 1l-2.5-1-2 3.5L6.6 11a7.5 7.5 0 000 2l-2.1 1.6 2 3.5 2.5-1c.5.4 1.1.7 1.7 1L11 21h4l.4-2.9c.6-.3 1.2-.6 1.7-1l2.5 1 2-3.5zM13 15a3 3 0 110-6 3 3 0 010 6z",
  cast: "M3 18v3h3a3 3 0 00-3-3zm0-4v2a7 7 0 017 7h2a9 9 0 00-9-9zm0-4v2a11 11 0 0111 11h2A13 13 0 003 10zm18-5H5a2 2 0 00-2 2v2h2V7h14v10h-6v2h6a2 2 0 002-2V7a2 2 0 00-2-2z",
  pip: "M19 11h-8v6h8zm4 8V4.98C23 3.88 22.1 3 21 3H3c-1.1 0-2 .88-2 1.98V19c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2zm-2 .02H3V4.97h18z",
  wifi: "M2 9a15 15 0 0 1 20 0M5.5 12.7a10 10 0 0 1 13 0M9 16.3a5 5 0 0 1 6 0M12 20h.01", nowifi: "M2 9a15 15 0 0 1 9-3.7M15.5 5.8A15 15 0 0 1 22 9M5.5 12.7a10 10 0 0 1 4-2.2M9 16.3a5 5 0 0 1 6 0M12 20h.01M3 3l18 18",
  cable: "M9 3v5M15 3v5M6 8h12v4a6 6 0 0 1-12 0zM12 18v3", bluetooth: "M7 7l10 10-5 5V2l5 5L7 17", sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6 19 19M5 19l1.4-1.4M17.6 6.4 19 5",
  lock: "M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4M12 15v2", folder: "M3 6h6l2 3h10v11H3z", file: "M6 3h8l4 4v14H6zM14 3v4h4",
  moon: "M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z", power: "M12 3v9M6.5 6.5a8 8 0 1 0 11 0", restart: "M20 12a8 8 0 1 1-2.5-5.8M20 3v5h-5", drive: "M5 9h14v12H5zM8 9V3h8v6M11 6h.01M14 6h.01",
  close: "M6 6l12 12M18 6L6 18", plus: "M12 5v14M5 12h14", check: "M5 13l4 4L19 7", dots: "M5 12h.01M12 12h.01M19 12h.01",
  search: "M10.5 17.5a7 7 0 1 1 0-14 7 7 0 0 1 0 14ZM16 16l5 5",
  home: "M3 11l9-8 9 8v9h-6v-6H9v6H3z", back: "M20 12H4m7-7-7 7 7 7", info: "M12 11v6m0-10h.01M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20Z",
  library: "M4 4v16M9 4v16m5-16 6 16", server: "M3 4h18v6H3zM3 14h18v6H3zM7 7h.01M7 17h.01",
  film: "M4 4h16v16H4zM4 8h16M4 16h16M8 4v16M16 4v16", tv: "M3 6h18v12H3zM8 21h8", music: "M9 18V5l12-2v13M9 18a3 3 0 11-3-3 3 3 0 013 3zm12-2a3 3 0 11-3-3 3 3 0 013 3z",
  up: "M7 11v9H3v-9zM7 11l4-8c2 0 3 1 3 3l-1 4h6a2 2 0 012 2l-2 6a2 2 0 01-2 2H7", down: "M7 13V4H3v9zM7 13l4 8c2 0 3-1 3-3l-1-4h6a2 2 0 002-2l-2-6a2 2 0 00-2-2H7",
  bell: "M6 16V10a6 6 0 0112 0v6l2 2H4zM10 21h4", list: "M4 6h16M4 12h16M4 18h10", clock: "M12 7v5l3 2M12 21a9 9 0 110-18 9 9 0 010 18z", gearline: "M12 15a3 3 0 100-6 3 3 0 000 6z", expand: "M4 14v6h6M20 10V4h-6M4 20l7-7M20 4l-7 7",
};
const FILLED = new Set(["play", "pause", "vol", "mute", "gear", "full", "cast", "pip", "back10", "fwd10"]);

export function icon(name, size = 20) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("width", size); s.setAttribute("height", size);
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", ICONS[name] || "");
  if (FILLED.has(name)) p.setAttribute("fill", "currentColor");
  else { p.setAttribute("fill", "none"); p.setAttribute("stroke", "currentColor"); p.setAttribute("stroke-width", "2"); p.setAttribute("stroke-linecap", "round"); p.setAttribute("stroke-linejoin", "round"); }
  s.append(p);
  return s;
}

/** Button. When the handler returns a promise the button disables itself with a spinner, then shows a tick (or a shake on error) so slow actions give feedback. */
export function btn(label, cls, onclick, ic) {
  const b = h("button", { class: "btn " + (cls || ""), type: "button" }, ic ? icon(ic, 18) : null, label);
  b.addEventListener("click", async (e) => {
    if (b.classList.contains("busy")) return;
    let r; try { r = onclick?.(e); } catch (err) { throw err; }
    if (!r || typeof r.then !== "function") return;
    b.classList.add("busy"); b.disabled = true;
    try { await r; b.classList.add("done"); } catch { b.classList.add("fail"); }
    finally { b.classList.remove("busy"); b.disabled = false; setTimeout(() => b.classList.remove("done", "fail"), 1200); }
  });
  return b;
}

export function toast(msg, ms = 3500) {
  const t = h("div", { class: "toast", role: "status" }, msg);
  document.getElementById("toasts").append(t);
  setTimeout(() => t.remove(), ms);
}

const NEW_MS = 14 * 24 * 3600 * 1000;

const tints = new Map();
/** Dominant colour of an image as "r,g,b" (saturation-weighted average of a 24x36 downsample), cached; null if unreadable or too grey. */
export function tintOf(url) {
  if (!tints.has(url)) tints.set(url, new Promise((res) => {
    const im = new Image();
    im.onload = () => {
      try {
        const c = document.createElement("canvas"); c.width = 24; c.height = 36;
        const x = c.getContext("2d", { willReadFrequently: true }); x.drawImage(im, 0, 0, 24, 36);
        const d = x.getImageData(0, 0, 24, 36).data; let r = 0, g = 0, b = 0, w = 0;
        for (let i = 0; i < d.length; i += 4) {
          const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]), s = mx ? (mx - mn) / mx : 0;
          if (mx < 40 || mn > 220) continue; // skip near-black and near-white
          const k = s * s + 0.02; r += d[i] * k; g += d[i + 1] * k; b += d[i + 2] * k; w += k;
        }
        res(w ? [r, g, b].map((v) => Math.min(255, Math.round((v / w) * 1.15))).join(",") : null);
      } catch { res(null); }
    };
    im.onerror = () => res(null); im.src = url;
  }));
  return tints.get(url);
}

// Artwork loads when its card comes near the screen. A long list would otherwise fetch every poster at once.
const artwork = new WeakMap();
const nearby = new IntersectionObserver(entries => {
  for (const { isIntersecting, target } of entries) if (isIntersecting) { nearby.unobserve(target); artwork.get(target)?.(); artwork.delete(target); }
}, { rootMargin: "600px", scrollMargin: "600px" });

/** Poster card. `item` is a library item; `shows` cards have {key, episodes, seasons}. */
// A tap anywhere else closes a long-pressed card's buttons.
document.addEventListener("touchstart", (e) => { for (const p of document.querySelectorAll(".poster.held")) if (!p.contains(e.target)) p.classList.remove("held"); }, { passive: true });

export function card(item, { href, onclick, badge } = {}) {
  const session = captureSession();
  const isShow = item.key != null && item.episodes != null;
  const poster = h("div", { class: "poster" }, item.poster ? null : h("span", { class: "ph" }, item.title));
  if (item.poster) { // fade the artwork in once it has loaded instead of popping
    const src = img(item.poster, ["l", "xl"].includes(document.body.dataset.thumbs) ? "w500" : "w342"), pic = h("div", { class: "pimg" }), im = new Image();
    // blur-up: a tiny w92 thumb (cached by the server after first use) shows blurred straight away, then the real art sharpens in over it
    const lo = img(item.poster, "w92"), tiny = new Image();
    tiny.onload = () => { if (!pic.classList.contains("hi")) { pic.style.backgroundImage = `url(${lo})`; pic.classList.add("on", "lo"); } };
    im.onload = () => { pic.style.backgroundImage = `url(${src})`; pic.classList.remove("lo"); pic.classList.add("on", "hi"); };
    artwork.set(poster, () => { tiny.src = lo; im.src = src; }); nearby.observe(poster); poster.append(pic);
  }
  const p = item.progress;
  if (badge) poster.append(h("span", { class: "badge" }, badge));
  else if (item.nextUp) poster.append(h("span", { class: "badge up" }, "Up next"));
  else if (item.added && Date.now() - item.added < NEW_MS) poster.append(h("span", { class: "badge" }, "NEW"));
  if (p && !p.watched && p.resumable) poster.append(h("div", { class: "bar" }, h("i", { style: { width: Math.min(100, (p.pos / p.duration) * 100) + "%" } })));
  if (p?.watched || (isShow && item.watched >= item.episodes)) poster.append(h("span", { class: "tick", title: "Watched" }, icon("check", 14)));
  // Desktop hover: quick Play and Watchlist without opening the page (app.js listens for hmp:quick).
  if ((item.type === "movie" || item.type === "episode") && item.id != null) {
    const quick = (action) => (e) => {
      e.preventDefault(); e.stopPropagation();
      if (session.isCurrent()) document.dispatchEvent(new CustomEvent("hmp:quick", { detail: { item, action, session } }));
    };
    poster.append(h("div", { class: "qa" }, h("button", { class: "ib", title: "Play", "aria-label": "Play " + item.title, onclick: quick("play") }, icon("play", 22)), h("button", { class: "ib", title: "Add to watchlist", "aria-label": "Watchlist " + item.title, onclick: quick("watchlist") }, icon("plus", 20))));
  }
  // Desktop hover: after a short hover, play the title's existing seek-preview frames over the poster (never triggers a build: ?peek=1).
  if (item.type === "movie" && item.id != null && matchMedia("(hover:hover) and (pointer:fine)").matches && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    let timer, tick, box;
    const stop = () => { clearTimeout(timer); clearInterval(tick); box?.remove(); box = null; };
    poster.addEventListener("pointerenter", () => { timer = setTimeout(async () => {
      try {
        if (!session.isCurrent()) return;
        const t = await session.api(`/api/media/${item.id}/trickplay?peek=1`);
        if (t.status !== "ready" || !session.isCurrent() || !poster.matches(":hover")) return;
        const s = poster.clientWidth / t.w; let i = 0;
        box = h("div", { class: "prev", style: { height: t.h * s + "px", backgroundImage: `url(${t.url})`, backgroundSize: `${t.cols * t.w * s}px auto` } });
        poster.append(box);
        const draw = () => { const n = i++ % t.count; box.style.backgroundPosition = `-${(n % t.cols) * t.w * s}px -${Math.floor(n / t.cols) * t.h * s}px`; };
        draw(); tick = setInterval(draw, 450);
      } catch { /* no preview */ }
    }, 650); });
    poster.addEventListener("pointerleave", stop);
  }
  // Touch: press and hold the poster to reveal the same Play / Watchlist buttons (a plain tap still opens the page).
  if (poster.querySelector(".qa")) {
    let timer, held = false;
    poster.addEventListener("touchstart", () => { held = false; timer = setTimeout(() => { held = true; poster.classList.add("held"); navigator.vibrate?.(15); }, 500); }, { passive: true });
    for (const ev of ["touchend", "touchmove", "touchcancel"]) poster.addEventListener(ev, () => clearTimeout(timer), { passive: true });
    poster.addEventListener("click", (e) => { if (held) { held = false; e.preventDefault(); e.stopPropagation(); } }, true);
    poster.addEventListener("contextmenu", (e) => { if (held) e.preventDefault(); });
  }
  const sub = isShow ? `${item.seasons} season${item.seasons === 1 ? "" : "s"} · ${item.episodes} ep` :
    item.type === "episode" ? `${epLabel(item)}${item.duration ? " · " + fmtDur(item.duration) : ""}` :
    item.type === "track" ? (item.artist || "") : [item.year, fmtDur(item.duration)].filter(Boolean).join(" · ");
  const a = h("a", { class: "card", href: href ?? (isShow ? `#/show/${encodeURIComponent(item.key)}` : `#/title/${item.id}`), onclick, tabIndex: 0 },
    poster, h("div", { class: "ct" }, item.title), h("div", { class: "cs" }, sub));
  // Shared-element transition: the clicked poster morphs into the detail page's art (route() in app.js runs the View Transition).
  if (item.poster) a.addEventListener("click", () => { for (const e of document.querySelectorAll(".poster")) e.style.viewTransitionName = ""; poster.style.viewTransitionName = "hero"; });
  return a;
}

export function rail(title, items, { seeAll, render } = {}) {
  if (!items?.length) return null;
  return h("section", { class: "rail" },
    h("div", { class: "rail-h" }, h("h2", null, title), seeAll ? h("a", { href: seeAll, class: "all" }, "See all") : null),
    h("div", { class: "row" }, items.map((i) => (render ? render(i) : card(i)))));
}

// Keep one menu open at a time and clamp it to the viewport.
let closeDropdown;
export function dropdown(trigger, options, { multi, onpick }) {
  trigger.type = "button";
  trigger.setAttribute("aria-expanded", "false");
  const menu = h("div", { class: "menu", hidden: true }, options.map(o =>
    h("button", { class: "mi" + (o.checked ? " on" : ""), type: "button", onclick: e => {
      e.stopPropagation();
      close();
      onpick(o.value, !o.checked);
    } }, multi ? h("span", { class: "cb" + (o.checked ? " on" : "") }, o.checked ? icon("check", 12) : null) : null, o.label)));
  const wrap = h("div", { class: "dd" }, trigger, menu);
  const close = () => {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", away);
    if (closeDropdown === close) closeDropdown = null;
  };
  const away = e => { if (!wrap.contains(e.target)) close(); };
  wrap.addEventListener("keydown", event => {
    if (event.key !== "Escape" || menu.hidden) return;
    close();
    trigger.focus();
  });
  trigger.addEventListener("click", e => {
    e.stopPropagation();
    if (!menu.hidden) { close(); return; }
    closeDropdown?.();
    closeDropdown = close;
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    menu.style.left = "0";
    const rect = menu.getBoundingClientRect();
    const viewport = document.documentElement.clientWidth;
    menu.style.left = Math.max(8 - rect.left, Math.min(0, viewport - 8 - rect.right)) + "px";
    document.addEventListener("click", away);
  });
  return wrap;
}

export const skeleton = (n = 6) => h("div", { class: "row skel" }, Array.from({ length: n }, () => h("div", { class: "card" }, h("div", { class: "poster" }))));
/** Empty state: a faint icon, the message, and an optional hint line underneath. */
export const empty = (msg, hint, ic = "film") => h("div", { class: "empty" }, icon(ic, 44), h("p", null, msg), hint ? h("p", { class: "hint" }, hint) : null);

/**
 * Coverflow: a row of covers in perspective with the middle one big, reflected and ringed; the page glows with its colour.
 * items: [{ art, title, sub, href, play? }]. Click a side cover or use ←/→ to move, Enter or the round button to open (or play) the middle one.
 */
export function coverflow(items, { square = false, pills = [], playLabel = "Open" } = {}) {
  const list = items.filter((x) => x.art).slice(0, 24);
  if (list.length < 3) return null;
  let i = Math.min(2, list.length - 1);
  const covers = list.map((it, n) => h("button", { class: "cf-c", tabIndex: -1, "aria-label": it.title, style: { backgroundImage: `url("${it.art}")` }, onclick: () => (n === i ? open() : set(n)) }));
  const title = h("div", { class: "cf-t" }), sub = h("div", { class: "cf-s" });
  const root = h("section", { class: "cflow" + (square ? " sq" : ""), tabIndex: 0, "aria-label": "Browse covers, use the left and right arrow keys" },
    h("div", { class: "cf-stage" }, covers), title, sub,
    h("div", { class: "cf-actions" }, h("button", { class: "cf-play", "aria-label": playLabel, onclick: () => (list[i].play || open)() }, icon("play", 30)), pills.map((p) => h("a", { class: "btn pill", href: p.href }, p.label))));
  const open = () => { const it = list[i]; if (it.href) location.hash = it.href; else it.play(); };
  function set(n) {
    i = Math.max(0, Math.min(list.length - 1, n));
    covers.forEach((c, k) => { const d = k - i; c.style.setProperty("--d", d); c.style.setProperty("--a", Math.abs(d)); c.classList.toggle("on", d === 0); c.hidden = Math.abs(d) > 4; });
    title.textContent = list[i].title; sub.textContent = list[i].sub || "";
    const art = list[i].art;
    tintOf(art).then((t) => { if (t && list[i].art === art) root.style.setProperty("--tint", t); });
  }
  root.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") { e.preventDefault(); set(i - 1); } else if (e.key === "ArrowRight") { e.preventDefault(); set(i + 1); } else if (e.key === "Enter" && e.target === root) open();
  });
  const stage = root.querySelector(".cf-stage");
  let start;
  stage.addEventListener("touchstart", (e) => {
    start = e.touches.length === 1 ? e.touches[0] : null;
  }, { passive: true });
  stage.addEventListener("touchend", (e) => {
    if (!start) return;
    const end = e.changedTouches[0], dx = end.clientX - start.clientX, dy = end.clientY - start.clientY;
    start = null;
    if (Math.abs(dx) < 36 || Math.abs(dx) <= Math.abs(dy)) return;
    e.preventDefault(); // A swipe must never activate the newly centered title.
    set(i - Math.sign(dx));
  }, { passive: false });
  root.addEventListener("wheel", (e) => { if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 20) { e.preventDefault(); set(i + Math.sign(e.deltaX)); } }, { passive: false });
  set(i);
  return root;
}
