// Persistent player: full overlay or mini bar, direct play / HLS (hls.js), subtitles, audio, quality, skip markers,
// auto-next, progress saving and Cast (Remote Playback API).
import { currentOwner as offlineOwner, urlFor } from "./offline.js";
import { bus, captureSession, getToken, fmtClock, epLabel, img } from "./api.js";
import { attachLiveTransport, isLiveTransport, liveTransport, loadHls } from "./live-ts.js";
import { profileLook } from "./profile-state.js";
import { h, icon, toast } from "./ui.js";
import { setTrackGain } from "./audiofx.js";
import { createViz, vizOn, setViz, STYLES, vizStyle, setVizStyle } from "./viz.js";
import { zapModes, zapIndexes, channelByNumber, loadGuard } from "./zap.js";

const webResume = new WeakMap();
const SAVE_EVERY_MS = 10_000;
const QUALITIES = [["Auto", 0], ["1080p", 1080], ["720p", 720], ["480p", 480]];
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function deviceCaps() {
  const v = document.createElement("video");
  const ok = (t) => !!v.canPlayType(t);
  const caps = { containers: ["mp4"], video: ["h264"], audio: ["aac", "mp3"] };
  if (ok('video/webm; codecs="vp9"')) { caps.containers.push("webm"); caps.video.push("vp9", "vp8"); }
  if (ok('video/mp4; codecs="av01.0.05M.08"')) caps.video.push("av1");
  if (ok('video/mp4; codecs="hvc1.1.6.L93.B0"')) caps.video.push("hevc");
  if (ok('audio/webm; codecs="opus"')) caps.audio.push("opus");
  if (ok("audio/flac")) caps.audio.push("flac");
  if (ok('audio/mp4; codecs="ac-3"')) caps.audio.push("ac3");
  if (ok('audio/mp4; codecs="ec-3"')) caps.audio.push("eac3");
  caps.containers.push("mp3", "flac", "ogg", "aac", "wav");
  return caps;
}

export function createPlayer(root, hooks = {}) {
  const S = { item: null, owner: null, queue: [], qi: 0, pb: null, base: 0, hls: null, maxHeight: 0, subIdx: -1, saveTimer: 0, lastSave: 0, markers: [], mode: "hidden", cast: null, hideTimer: 0, resumeAt: 0, next: null, speed: 1, channel: null, chapters: [], sleep: null, trick: null };
  const stopSession = (session, sid) => {
    if (sid) session.api(`/api/hls/${sid}`, { method: "DELETE", keepalive: true }).catch(() => {});
  };
  const video = h("video", { playsInline: true, preload: "auto", crossOrigin: "anonymous" });
  const castVid = h("video", { hidden: true, crossOrigin: "anonymous" });
  let active = video;

  // ---- DOM ------------------------------------------------------------------
  const title = h("div", { class: "pl-title" });
  const sub = h("div", { class: "pl-sub" });
  const seekBar = h("input", { type: "range", class: "seek", min: 0, max: 1000, value: 0, "aria-label": "Seek" });
  const cur = h("span", { class: "tm" }, "0:00");
  const dur = h("span", { class: "tm" }, "0:00");
  const playBtn = h("button", { class: "ib", title: "Play/Pause (space)", onclick: () => toggle() }, icon("play", 26));
  const volBtn = h("button", { class: "ib nophone", title: "Mute (m)", onclick: () => { video.muted = !video.muted; syncVol(); } }, icon("vol"));
  const vol = h("input", { type: "range", class: "vol", min: 0, max: 1, step: 0.05, value: 1, "aria-label": "Volume", oninput: () => { video.volume = +vol.value; video.muted = false; syncVol(); } });
  const gear = h("button", { class: "ib", title: "Settings", onclick: () => { panel.hidden = !panel.hidden; if (!panel.hidden) renderPanel(); } }, icon("gear"));
  const startOverBtn = h("button", { class: "ib txt", title: "Play this programme from the start", onclick: () => startOver() }, "Start over");
  // Favourites are shared with the TV guide (server, per profile): "l<id>" live channel, "t<id>" library channel. "Favs only" makes CH+/CH- and the neighbour chips skip the rest.
  const favBtn = h("button", { class: "ib txt", title: "Favourite this channel (V)", onclick: () => favToggle() }, "★");
  const zapBtn = h("button", { class: "ib txt", title: "Cycle all channels, favourites and groups (Z)", onclick: () => zapToggle() }, "Zap: all");
  const chBtns = h("span", { class: "chbtns", hidden: true },
    h("button", { class: "ib txt", title: "Previous channel (Page Down)", onclick: () => chStep(-1) }, "CH−"),
    h("button", { class: "ib txt", title: "Next channel (Page Up)", onclick: () => chStep(1) }, "CH+"),
    h("button", { class: "ib txt", title: "Last channel (Backspace)", onclick: () => lastCh() }, "Last"),
    h("button", { class: "ib txt", title: "Channel list (G)", onclick: () => toggleGuide() }, "Guide"),
    favBtn, zapBtn,
    startOverBtn);
  const castBtn = h("button", { class: "ib", title: "Connect to TV", "aria-label": "Connect to TV", onclick: async () => {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    window.dispatchEvent(new Event("nerdflix-connect"));
  } }, icon("cast"));
  const skipBtn = h("button", { class: "btn primary skip", hidden: true });
  const nextCard = h("div", { class: "nextcard", hidden: true });
  const spinner = h("div", { class: "spin", hidden: true });
  const errBox = h("div", { class: "perr", hidden: true });
  const panel = h("div", { class: "spanel", hidden: true });
  const toolbar = h("div", { class: "pl-top" },
    h("button", { class: "ib", title: "Minimise (Esc)", onclick: () => setMode("mini") }, icon("expand")),
    h("div", { class: "pl-ttl" }, title, sub),
    h("button", { class: "ib", title: "Close", onclick: () => close() }, icon("close")));
  const tip = h("div", { class: "seektip", hidden: true }, h("div", { class: "tpimg" }), h("span"));
  const bar = h("div", { class: "pl-bar" }, tip, seekBar,
    h("div", { class: "pl-row" }, playBtn,
      h("button", { class: "ib", title: "Back 10s (←)", onclick: () => seekTo(pos() - 10) }, icon("back10")),
      h("button", { class: "ib", title: "Forward 10s (→)", onclick: () => seekTo(pos() + 10) }, icon("fwd10")),
      volBtn, vol, h("span", { class: "tms" }, cur, " / ", dur), chBtns, h("span", { class: "grow" }),
      castBtn, h("button", { class: "ib nophone", title: "Picture in picture", onclick: () => (document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture?.().catch(() => {})) }, icon("pip")),
      gear, h("button", { class: "ib", title: "Fullscreen (f)", onclick: () => toggleFull() }, icon("full"))));
  const miniBar = h("div", { class: "mini-bar" },
    h("button", { class: "ib", onclick: (e) => { e.stopPropagation(); toggle(); } }, icon("play")),
    h("div", { class: "mini-t" }), h("button", { class: "ib", onclick: (e) => { e.stopPropagation(); close(); } }, icon("close")),
    h("div", { class: "mini-prog" }, h("i")));
  const recs = h("div", { class: "recs", hidden: true });
  const chStrip = h("div", { class: "chstrip", hidden: true });
  const chNum = h("div", { class: "chnum", hidden: true });
  const chInfo = h("div", { class: "chinfo", "aria-live": "polite" });
  const gde = h("div", { class: "miniguide", hidden: true });
  const lyr = h("div", { class: "lyrics", hidden: true });
  const viz = createViz(video, () => S.mode === "full" && root.classList.contains("audio") && vizOn() && !video.paused);
  video.addEventListener("play", viz.poke);
  root.append(video, castVid, viz.canvas, lyr, toolbar, bar, chStrip, chNum, chInfo, gde, skipBtn, nextCard, spinner, errBox, panel, recs, miniBar);
  root.classList.add("player");
  root.hidden = true;

  const miniTitle = miniBar.querySelector(".mini-t");
  const miniPlay = miniBar.querySelector("button"), miniProg = miniBar.querySelector(".mini-prog i");
  const setPlayIcon = (playing) => { for (const [b, s] of [[playBtn, 26], [miniPlay, 20]]) b.replaceChildren(icon(playing ? "pause" : "play", s)); };
  const syncVol = () => volBtn.replaceChildren(icon(video.muted || video.volume === 0 ? "mute" : "vol"));

  function setMode(m) {
    S.mode = m;
    root.hidden = m === "hidden";
    root.classList.toggle("mini", m === "mini");
    document.body.classList.toggle("playing", m === "full");
    if (m !== "full") { panel.hidden = true; gde.hidden = true; }
    if (m !== "full") hideRecs();
    viz.poke();
  }
  root.addEventListener("click", (e) => { if (S.mode === "mini" && !e.target.closest("button")) setMode("full"); else if (S.mode === "full" && e.target === video) { if (S.tapWake) S.tapWake = false; else toggle(); } }); // first touch only reveals the controls
  root.addEventListener("dblclick", (e) => { // phone: double-tap the left/right half to jump 10 s; desktop: double-click for fullscreen
    if (S.mode !== "full" || e.target !== video) return;
    if (matchMedia("(hover: none)").matches) seekTo(pos() + (e.offsetX < video.clientWidth / 2 ? -10 : 10)); else toggleFull();
  });
  root.addEventListener("mousemove", wake);
  root.addEventListener("touchstart", () => { S.tapWake = !root.classList.contains("awake"); wake(); }, { passive: true });
  function wake() { root.classList.add("awake"); clearTimeout(S.hideTimer); S.hideTimer = setTimeout(() => { if (!active.paused && panel.hidden) root.classList.remove("awake"); }, 3000); }

  // Touch: swipe down on the full player to minimise it (keep browsing), swipe sideways on the mini player to dismiss it.
  let sw = null;
  root.addEventListener("touchstart", (e) => { sw = e.touches.length === 1 && !e.target.closest("input,button,.recs,.spanel") ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; }, { passive: true });
  root.addEventListener("touchend", (e) => {
    if (!sw) return;
    const dx = e.changedTouches[0].clientX - sw.x, dy = e.changedTouches[0].clientY - sw.y; sw = null;
    if (S.mode === "full" && dy > 90 && Math.abs(dx) < dy / 2) setMode("mini");
    else if (S.mode === "mini" && Math.abs(dx) > 80 && Math.abs(dy) < Math.abs(dx) / 2) close();
  }, { passive: true });

  // YouTube-style: pause a film or episode for a moment (or finish one with nothing queued) and "More like this" appears over the picture.
  let recTimer = 0;
  function hideRecs() { clearTimeout(recTimer); recs.hidden = true; }
  function showRecs() {
    if (S.mode !== "full" || S.channel || !S.item || S.item.type === "track" || !S.similar?.length) return;
    recs.replaceChildren(h("div", { class: "recs-h" }, "More like this"),
      h("div", { class: "recs-row" }, S.similar.slice(0, 12).map((s) => h("button", { class: "rec", onclick: () => start(s, { fresh: true, session: S.owner.session }) },
        s.poster ? h("img", { src: img(s.poster, "w342"), alt: "", loading: "lazy" }) : h("span", { class: "rec-n" }, s.title.slice(0, 1)),
        h("span", null, s.title), s.year ? h("small", null, s.year) : null))));
    recs.hidden = false;
  }

  // ---- position / seeking ----------------------------------------------------
  const total = () => {
    if (S.channel?.live) return 0;
    if (S.item?.type === "web" && !S.pb?.duration && Number.isFinite(active.duration)) return S.base + active.duration;
    return S.pb?.duration || active.duration || 0;
  };
  const pos = () => { const p = S.base + (active.currentTime || 0), d = total(); return d ? Math.min(p, d) : p; }; // HLS timestamps can run a hair past the probed duration

  function toggle() { if (active.paused) active.play().catch(() => {}); else active.pause(); }

  function seekTo(t, opts) {
    if (!S.pb || S.channel?.live) return;
    if (S.room && !opts?.room) void pushRoom({ pos: t });
    t = S.item?.type === "web" && !S.pb.duration ? Math.max(0, t) : Math.max(0, Math.min(t, Math.max(0, total() - 1)));
    const rel = t - S.base;
    if (S.pb.mode === "direct") { active.currentTime = t; return; }
    if (S.cast) return restartAt(t, opts);
    const end = active.seekable.length ? active.seekable.end(active.seekable.length - 1) : 0;
    if (rel >= 0 && rel <= end - 2) active.currentTime = rel; // inside the part ffmpeg already produced
    else return restartAt(t, opts); // new HLS session starting at t
  }

  // ---- loading a title ---------------------------------------------------------
  let playlistWait;
  async function waitForBurnedPlaylist(url) {
    const controller = new AbortController();
    playlistWait = controller;
    const timer = setTimeout(() => controller.abort(), 65_000);
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        const pending = response.status === 503 && response.headers.get("Retry-After") === "1";
        await response.arrayBuffer();
        if (response.ok) return;
        if (!pending) throw new Error("Playlist request failed (HTTP " + response.status + ")");
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000));
      }
      throw new Error("Timed out waiting for the subtitle playlist");
    } finally {
      clearTimeout(timer);
      if (playlistWait === controller) playlistWait = null;
    }
  }

  async function load(start, opts = {}) {
    const it = S.item;
    const owner = S.owner;
    if (!owner || !it) return;
    spinner.hidden = false; errBox.hidden = true;
    const old = S.pb?.sid;
    const { session } = owner;
    teardownMedia();
    // A newer load (quick channel zaps, a seek during a slow tune) wins: the older answer is dropped and its session stopped so it cannot hold a tuner.
    const guard = loadGuard(S, (p) => stopSession(session, p?.sid));
    const stale = guard.stale;
    try {
      if (S.channel?.live) {
        const transport = await liveTransport();
        if (!guard.current()) return;
        // SAP / extra audio and picture subtitles: the server lists the stream's tracks; picking one restarts the tuner with it
        const pb = await session.api(`/api/live/channels/${S.channel.id}/playback`, {
          method: "POST", body: { replace: old, audio: opts.audioIndex ?? S.audioIndex, sub: S.burn, transport },
        }).catch(error => {
          const fallback = S.channel?.publicUrl;
          if (error.status || !fallback || !guard.current() || !session.isCurrent()) throw error;
          const url = new URL(fallback);
          if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw error;
          return { mode: /\.m3u8$/i.test(url.pathname) ? "hls" : "direct", url: url.href, sid: null };
        });
        if (pb.mode === "hls") await loadHls();
        if (stale(pb)) return;
        setTrackGain(video, null); // no loudness data for live, but a previous track's gain must not carry over
        const lab = (t, i, what) => (t.lang ? t.lang.toUpperCase() : what + " " + (i + 1)) + " · " + t.codec;
        S.pb = { ...pb, subtitles: [], audio: (pb.audioTracks || []).map((t, i) => ({ index: t.index, label: lab(t, i, "Audio") })), bitmapSubtitles: (pb.subTracks || []).map((t, i) => ({ index: t.index, label: lab(t, i, "Subtitle") })), plan: { reasons: ["live"] } }; S.base = 0; S.audioIndex = pb.audioSel ?? undefined;
        S.loadedOwner = owner;
        attach(S.pb, 0); dur.textContent = ""; return;
      }
      if (it.type === "web") {
        const pb = await session.api(`/api/web/${it.id}/playback`, {
          method: "POST", body: { start, replace: old, server: S.mirror, audio: opts.audioIndex ?? S.audioIndex },
        });
        if (pb.mode === "hls") await loadHls();
        if (stale(pb)) return;
        S.pb = { ...pb, subtitles: [], bitmapSubtitles: [],
          audio: (pb.audioTracks || []).map((t, i) => ({ index: t.index,
            label: [t.lang?.toUpperCase() || "Audio " + (i + 1), t.codec].filter(Boolean).join(" · ") })) };
        S.base = pb.start;
        S.mirror = pb.server ?? S.mirror;
        S.audioIndex = pb.audioSel ?? undefined;
        S.loadedOwner = owner;
        setTrackGain(video, null);
        attach(S.pb, start);
        return;
      }
      if (it.offline) { // saved file: no server round trip, no transcode
        const blob = await urlFor(it, owner.offline);
        if (!guard.current()) { URL.revokeObjectURL(blob); return; }
        S.blob = blob;
        setTrackGain(video, null);
        S.pb = { mode: "direct", url: S.blob, subtitles: [], audio: [], bitmapSubtitles: [], plan: { reasons: [] }, gain: null }; S.base = 0; S.audioIndex = undefined;
        S.loadedOwner = owner;
        attach(S.pb, start); return;
      }
      const pb = await session.api(`/api/media/${it.id}/playback`, { method: "POST", body: { caps: deviceCaps(), start, maxHeight: S.maxHeight || undefined, audioIndex: opts.audioIndex ?? S.audioIndex, cast: !!S.cast, castBase: S.cast && location.protocol === "https:" ? location.origin : undefined, burnSub: S.burn, replace: old } });
      if (pb.mode === "hls") await loadHls();
      if (stale(pb)) return;
      S.pb = pb; S.loadedOwner = owner; setTrackGain(video, pb.gain ?? null); S.base = pb.mode === "hls" ? pb.start : 0; S.audioIndex = pb.audioIndex;
      if (S.subIdx === undefined) S.subIdx = pb.subtitleIndex ?? -1; // server suggestion from the language settings, until the viewer picks
      if (!S.cast && pb.mode === "hls" && pb.plan?.reasons?.includes("burn-in subtitles")) {
        await waitForBurnedPlaylist(pb.url);
        if (!guard.current()) return;
      }
      attach(pb, start);
    } catch (e) {
      if (guard.current()) showError(e.message, e.status === 403);
      if (opts.throwOnError) throw e;
    }
  }
  const restartAt = (t, opts) => { const was = !active.paused; S.wasPlaying = was; return load(t, opts); };

  function attach(pb, start) {
    const el = S.cast ? castVid : video;
    active = el;
    el.querySelectorAll("track").forEach((t) => t.remove());
    if (isLiveTransport(pb)) {
      const url = S.owner.session.url(pb.url);
      S.stopTransport = attachLiveTransport(el, url, () => showError("Could not decode the live MPEG-TS stream"));
    } else if (pb.mode === "hls") {
      // AirPlay needs the stream URL. An hls.js MediaSource exposes a local blob URL.
      const nativeAirPlay = !S.owner.offline && !S.channel?.live && S.item.type !== "web" &&
        typeof el.webkitShowPlaybackTargetPicker === "function" && el.canPlayType("application/vnd.apple.mpegurl");
      if (!S.cast && !nativeAirPlay && window.Hls?.isSupported()) {
        S.hls = new window.Hls({ enableWorker: true, maxBufferLength: 30, manifestLoadingMaxRetry: 6 });
        S.hls.on(window.Hls.Events.ERROR, (_, d) => { if (!d.fatal) return;
          const h = S.hls; S.recover = (S.recover || 0) + 1;
          if (S.recover <= 3 && d.type === window.Hls.ErrorTypes.NETWORK_ERROR) h.startLoad(); // a hiccup or a segment not written yet: try again
          else if (S.recover <= 3 && d.type === window.Hls.ErrorTypes.MEDIA_ERROR) h.recoverMediaError();
          else showError(`Playback failed (${d.type}: ${d.details})`);
        });
        S.recover = 0;
        S.hls.loadSource(pb.url); S.hls.attachMedia(el);
      } else el.src = pb.url; // Safari / cast receivers play HLS natively
    } else el.src = pb.url;
    if (!S.cast) for (const s of pb.subtitles) {
      // Cues are in media time; an HLS session starting at `base` has a video clock that starts at 0, so shift them.
      const t = h("track", { kind: "subtitles", label: s.label, srclang: s.lang || "und", src: s.url, dataset: { idx: s.index } });
      const base = S.base;
      if (base) t.addEventListener("load", () => { for (const c of t.track.cues || []) { c.startTime -= base; c.endTime -= base; } }, { once: true });
      el.append(t);
      t.track.mode = "hidden"; // forces the cues to load now so the shift above runs
    }
    el.playbackRate = S.speed;
    const go = () => {
      spinner.hidden = true;
      if (pb.mode === "direct" && start > 0) el.currentTime = start;
      applySub();
      if (S.wasPlaying !== false && !S.room?.paused) el.play().catch(() => {});
      S.wasPlaying = undefined;
    };
    el.addEventListener("loadedmetadata", go, { once: true });
    dur.textContent = fmtClock(pb.duration);
  }

  function teardownMedia() {
    playlistWait?.abort();
    S.hls?.destroy(); S.hls = null;
    S.stopTransport?.(); S.stopTransport = null;
    for (const v of [video, castVid]) { v.removeAttribute("src"); v.load(); }
    if (S.blob) { URL.revokeObjectURL(S.blob); S.blob = null; }
  }

  function showError(msg, refused) {
    spinner.hidden = true; errBox.hidden = false;
    errBox.replaceChildren(h("strong", null, "Can't play this right now."), h("p", null, refused ? msg[0].toUpperCase() + msg.slice(1) + "." : S.channel?.live ? "The channel did not start. All tuners or connections may be in use, or the signal is down." : "Check that the file is reachable and try again."),
      ...(refused ? [] : [h("details", null, h("summary", null, "Technical details"), h("code", null, msg))]),
      h("button", { class: "btn", onclick: () => load(pos()) }, "Retry"));
  }

  // ---- subtitles ----------------------------------------------------------------
  function applySub() {
    for (const t of video.textTracks) t.mode = "disabled";
    if (S.subIdx < 0) return;
    const el = [...video.querySelectorAll("track")].find((e) => +e.dataset.idx === S.subIdx);
    if (el?.track) el.track.mode = "showing";
  }

  // Burned-in (image) subtitles are part of the transcode; picking anything else drops them.
  const unburn = () => { if (S.burn != null) { S.burn = undefined; restartAt(pos()); } };

  // Remember the last subtitle pick for the "learn from what I pick" mode (language code, or "off").
  const learnSub = (lang) => { const l = lang === "off" ? "off" : (lang || "").slice(0, 3); if (l) S.owner?.session.api("/api/settings", { method: "PUT", body: { subLearned: l } }).catch(() => {}); };

  // ---- sleep timer: pauses after N minutes, or at the end of the current chapter (-1) ----
  const fmtT = (t) => { t = Math.floor(t); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
  function setSleep(min) {
    clearTimeout(S.sleepT); S.sleepT = 0; S.sleep = null;
    if (!min) return;
    if (min === -2) { S.sleep = { min }; clearInterval(nextTimer); nextCard.hidden = true; return; } // the "ended" handler stops
    S.sleep = { min };
    const stop = () => { active.pause(); S.sleep = null; toast("Sleep timer: paused"); };
    if (min > 0) S.sleepT = setTimeout(stop, min * 60_000);
    else { // ponytail: polls once a second; fine for one timer
      const end = S.chapters.find((c) => pos() >= c.start && pos() < c.end)?.end;
      const iv = setInterval(() => { if (!S.sleep || S.sleep.min !== -1) return clearInterval(iv); if (end == null || pos() >= end - 0.5) { clearInterval(iv); stop(); } }, 1000);
    }
  }

  // ---- watch together: a room on the server holds the title, the position and whether it is paused ----
  const me = Math.random().toString(36).slice(2).padEnd(10, "0");
  const canShare = () => !!S.item && !S.channel && !S.item.offline && !["track", "web"].includes(S.item.type);
  const roomLink = () => `${new URL(S.room.session.url("/"), location.href).origin}/#/together/${S.room.code}`;
  const shareRoom = () => navigator.clipboard?.writeText(roomLink()).then(() => toast("Link copied. Send it to the others."), () => prompt("Send this link", roomLink())) ?? prompt("Send this link", roomLink());
  function leaveRoom() { clearInterval(S.room?.timer); S.room = null; }
  function enterRoom(state, session) {
    leaveRoom();
    S.room = { ...state, session, sent: 0, corrected: 0 };
    S.room.timer = setInterval(() => void followRoom(), 2000);
  }
  async function openRoom() {
    const { id, session } = S.owner;
    try {
      const state = await session.api("/api/together", { method: "POST", body: { mediaId: id, pos: pos(), paused: active.paused } });
      if (S.owner?.id !== id || S.owner.session !== session) return;
      enterRoom(state, session); shareRoom(); tab = "room"; renderPanel();
    } catch (e) { toast(e.message); }
  }
  async function pushRoom(change) {
    const room = S.room;
    room.sent++; // answers to questions asked before this are out of date
    Object.assign(room, change);
    try {
      const state = await room.session.api(`/api/together/${room.code}`, { method: "PUT", body: { mediaId: room.mediaId, paused: room.paused, pos: change.pos ?? pos() } });
      if (S.room === room) room.revision = state.revision;
    } catch (e) { if (S.room === room) toast(e.message); }
  }
  // A stream that restarts also pauses for a moment. Only a pause that lasts is someone's choice.
  function roomPressed() {
    if (S.room) setTimeout(() => { if (S.room && active.readyState >= 2 && !active.ended && !active.seeking && active.paused !== S.room.paused) void pushRoom({ paused: active.paused }); }, 400);
  }
  async function followRoom() {
    const room = S.room, sent = room.sent;
    if (room.asking) return;
    room.asking = true;
    try {
      const state = await room.session.api(`/api/together/${room.code}?me=${me}`);
      if (S.room !== room || room.sent !== sent) return;
      const changed = state.revision !== room.revision;
      Object.assign(room, state);
      if (changed && state.by) toast(`${state.by} ${state.paused ? "paused" : "changed the playback"}`);
      if (S.item.id !== state.mediaId) return start(await room.session.api(`/api/media/${state.mediaId}`), { from: state.pos, fresh: true, session: room.session });
      if (active.readyState < 2 || !spinner.hidden) return;
      const off = Math.abs(pos() - state.pos);
      // A converted stream needs seconds to restart, so give each correction time to settle.
      if (off > (state.paused ? 1 : 2.5) && (changed || Date.now() - room.corrected > 12_000)) { room.corrected = Date.now(); seekTo(state.pos, { room: true }); }
      if (state.paused && !active.paused) active.pause(); else if (!state.paused && active.paused && !active.ended) active.play().catch(() => {});
    } catch (e) {
      if (S.room === room && e.status === 404) { leaveRoom(); toast(e.message); }
    } finally { room.asking = false; }
  }
  async function joinRoom(state, session) {
    const item = await session.api(`/api/media/${state.mediaId}`);
    enterRoom(state, session);
    await start(item, { from: state.pos, fresh: true, session });
  }

  // ---- settings panel --------------------------------------------------------------
  let tab = "main";
  const endOf = () => `End of this ${{ episode: "episode", track: "song" }[S.item?.type] ?? "title"}`;
  function renderPanel() {
    const pb = S.pb;
    const activeSubtitle = S.burn != null
      ? pb?.bitmapSubtitles?.find((s) => s.index === S.burn)?.label ?? "On"
      : pb?.subtitles.find((s) => s.index === S.subIdx)?.label ?? "Off";
    const row = (label, value, to) => h("button", { class: "mi", onclick: () => { tab = to; renderPanel(); } }, label, h("span", { class: "grow" }), h("small", null, value));
    const opt = (label, on, fn) => h("button", { class: "mi" + (on ? " on" : ""), onclick: () => { fn(); tab = "main"; renderPanel(); } }, on ? icon("check", 14) : h("span", { class: "sp" }), label);
    const back = h("button", { class: "mi back", onclick: () => { tab = "main"; renderPanel(); } }, "‹ Back");
    let kids;
    if (tab === "quality") kids = [back, ...QUALITIES.map(([l, v]) => opt(l, S.maxHeight === v, () => { S.maxHeight = v; restartAt(pos()); }))];
    else if (tab === "subs") kids = [back, opt("Off", S.subIdx < 0 && S.burn == null, () => { S.subIdx = -1; applySub(); learnSub("off"); unburn(); }), ...(pb?.subtitles || []).map((s) => opt(s.label, S.subIdx === s.index, () => { S.subIdx = s.index; applySub(); learnSub(s.lang); unburn(); })),
      ...(pb?.bitmapSubtitles || []).map((s) => opt(s.label + " (image, burned in)", S.burn === s.index, () => { S.subIdx = -1; applySub(); S.burn = s.index; restartAt(pos()); }))];
    else if (tab === "audio") kids = [back, ...(pb?.audio || []).map((a) => opt(a.label, S.audioIndex === a.index, () => { S.audioIndex = a.index; restartAt(pos(), { audioIndex: a.index }); }))];
    else if (tab === "chapters") kids = [back, ...S.chapters.map((c) => opt(c.title || fmtT(c.start), pos() >= c.start && pos() < c.end, () => seekTo(c.start)))];
    else if (tab === "sleep") kids = [back, opt("Off", !S.sleep, () => setSleep(0)), ...[15, 30, 45, 60].map((m) => opt(m + " min", S.sleep?.min === m, () => setSleep(m))), S.chapters.length ? opt("End of chapter", S.sleep?.min === -1, () => setSleep(-1)) : null,
      total() ? opt(endOf(), S.sleep?.min === -2, () => setSleep(-2)) : null];
    else if (tab === "room") kids = [back, h("p", { class: "note" }, S.room.members.length ? "Here: " + S.room.members.join(", ") : "Waiting for others to join."),
      h("button", { class: "mi", onclick: shareRoom }, "Copy the link"), h("button", { class: "mi", onclick: () => { leaveRoom(); tab = "main"; renderPanel(); } }, "Leave")];
    else if (tab === "viz") kids = [back, opt("Off", !vizOn(), () => setViz(false)), ...STYLES.map((n) => opt(n[0].toUpperCase() + n.slice(1), vizOn() && vizStyle() === n, () => { setViz(true); setVizStyle(n); viz.poke(); }))];
    else if (tab === "speed") kids = [back, ...SPEEDS.map((v) => opt(v === 1 ? "Normal" : v + "×", S.speed === v, () => { S.speed = v; active.playbackRate = v; }))];
    else kids = [row("Quality", S.maxHeight ? S.maxHeight + "p" : pb?.mode === "direct" ? "Original" : "Auto", "quality"),
      row("Subtitles", activeSubtitle, "subs"),
      (pb?.audio.length ?? 0) > 1 ? row("Audio", pb.audio.find((a) => a.index === S.audioIndex)?.label ?? "", "audio") : null,
      S.chapters.length ? row("Chapters", S.chapters.find((c) => pos() >= c.start && pos() < c.end)?.title ?? "", "chapters") : null,
      row("Sleep timer", S.sleep ? ({ "-1": "End of chapter", "-2": endOf() })[S.sleep.min] ?? S.sleep.min + " min" : "Off", "sleep"),
      canShare() ? (S.room ? row("Watch together", String(S.room.members.length || ""), "room") : h("button", { class: "mi", onclick: () => void openRoom() }, "Watch together")) : null,
      canShare() && hooks.addSubtitles?.() ? h("button", { class: "mi", onclick: () => { panel.hidden = true; const { id, session } = S.owner; hooks.addSubtitles()(S.item, session, (index) => {
        if (S.owner?.id === id) { S.subIdx = index; void restartAt(pos()); } }); } }, "Add subtitles…") : null,
      root.classList.contains("audio") ? row("Visualiser", vizOn() ? vizStyle()[0].toUpperCase() + vizStyle().slice(1) : "Off", "viz") : null,
      row("Speed", S.speed === 1 ? "Normal" : S.speed + "×", "speed"),
      pb ? h("p", { class: "note" }, pb.mode === "direct" ? "Direct play" : `Transcoding: ${pb.plan.reasons.join(", ") || "compat"}${pb.encoder ? " · " + pb.encoder : ""}`) : null];
    panel.replaceChildren(...kids.filter(Boolean));
  }

  // ---- skip intro / credits / auto-next ------------------------------------------------
  let nextTimer = 0;
  const upNext = () => (S.channel ? null : S.queue[S.qi + 1] || S.next); // next in the queue, else the next episode of the show
  // Lyrics for tracks: synced lines highlight in a block above the controls (click a line to seek); unsynced text just scrolls as plain lines.
  let lyrIdx = -2;
  function showLyric(t) {
    const L = S.lyrics;
    if (!L?.lines.length) { lyr.hidden = true; return; }
    lyr.hidden = false;
    if (!L.synced) { if (lyrIdx !== -1) { lyrIdx = -1; lyr.replaceChildren(...L.lines.map((l) => h("p", null, l.text))); } return; }
    let i = -1; while (i + 1 < L.lines.length && L.lines[i + 1].t <= t + 0.2) i++;
    if (i === lyrIdx) return;
    lyrIdx = i;
    const at = (k) => L.lines[k]?.text ?? "";
    lyr.replaceChildren(h("p", { class: "dim" }, at(i - 1)), h("p", { class: "cur", onclick: () => seekTo(L.lines[i]?.t ?? 0) }, at(i) || "♪"), h("p", { class: "dim" }, at(i + 1)));
  }
  const autoSkip = () => {
    const look = profileLook();
    if (look) return look.autoskip;
    try { return !!JSON.parse(localStorage.getItem("hmp_display") || "{}").autoskip; } catch { return false; }
  };
  function tick() {
    if (S.channel?.live) { cur.textContent = "● LIVE"; miniTitle.textContent = S.item.title + " · LIVE"; return; }
    const t = pos();
    miniProg.style.width = total() ? Math.min(100, (t / total()) * 100) + "%" : "0";
    const m = S.markers.find((x) => t >= x.start && t < x.end - 1);
    if (m && !S.cast) {
      skipBtn.hidden = false;
      skipBtn.textContent = m.kind === "intro" ? "Skip intro" : "Skip credits";
      skipBtn.onclick = () => (m.kind === "credits" && upNext() ? playNext() : seekTo(m.end));
      if (!m.auto && autoSkip()) { m.auto = true; skipBtn.onclick(); } // Settings > Display > auto-skip: once per marker, so seeking back is not fought
    } else skipBtn.hidden = true;
    showLyric(t);
    seekBar.value = total() ? Math.round((t / total()) * 1000) : 0;
    cur.textContent = fmtClock(t);
    miniTitle.textContent = `${S.item?.title ?? ""} · ${fmtClock(t)}`;
    const left = total() - t;
    if (S.sleep?.min !== -2 && upNext() && left > 0 && left <= 15 && !active.paused && nextCard.hidden) showNextCard();
    if (left > 15 && !nextCard.hidden) { nextCard.hidden = true; clearTimeout(nextTimer); }
    if (Date.now() - S.lastSave > SAVE_EVERY_MS) saveProgress();
  }
  function showNextCard() {
    const n = upNext();
    nextCard.hidden = false;
    let s = 8;
    const label = h("small", null), fill = h("i");
    const art = n.backdrop || n.poster;
    const upd = () => { label.textContent = `Up next in ${s}s`; fill.style.width = ((8 - s) / 8) * 100 + "%"; };
    upd();
    nextCard.replaceChildren(art ? h("img", { src: img(art, "w342"), alt: "" }) : null,
      h("div", { class: "nx" }, label, h("strong", null, n.title + (n.season != null ? " · " + epLabel(n) : "")),
        h("div", { class: "nbtn" }, h("button", { class: "btn primary", onclick: () => playNext() }, "Play now"), h("button", { class: "btn", onclick: () => { clearInterval(nextTimer); nextCard.hidden = true; S.next = null; S.queue = []; } }, "Cancel"))),
      h("div", { class: "nbar" }, fill));
    clearInterval(nextTimer);
    nextTimer = setInterval(() => { if (--s <= 0) playNext(); else upd(); }, 1000);
  }
  async function playNext() {
    clearInterval(nextTimer); nextCard.hidden = true;
    if (!S.owner) return;
    if (S.qi + 1 < S.queue.length) return start(S.queue[S.qi + 1], { queue: S.queue, index: S.qi + 1, fresh: true, session: S.owner.session });
    if (S.next) return start(S.next, { fresh: true, session: S.owner.session });
  }

  // ---- scrobbling: count real listening time (seeks do not add), report once the track has played long enough ----
  let scrob = null;
  function countListen() {
    if (!scrob || scrob.sent || S.item?.type !== "track" || active.paused) { if (scrob) scrob.last = null; return; }
    const t = active.currentTime, d = total();
    if (scrob.last != null && t - scrob.last > 0 && t - scrob.last < 2) scrob.played += t - scrob.last;
    scrob.last = t;
    if (d >= 30 && scrob.played >= Math.min(240, d / 2)) {
      scrob.sent = true; // same rule as the server; it checks again before submitting
      S.owner.session.api("/api/scrobble", { method: "POST", body: { id: S.owner.id, startedAt: scrob.startedAt, playedSec: scrob.played } }).catch(() => {});
    }
  }

  // ---- progress ---------------------------------------------------------------------------
  function saveProgress(final, at = pos()) {
    S.lastSave = Date.now();
    const d = total();
    if (!S.item || S.loadedOwner !== S.owner || S.channel || !Number.isFinite(d) || !d || (at < 1 && !final)) return;
    const { session, id } = S.owner;
    if (S.item.type === "web") {
      if (!webResume.has(session)) webResume.set(session, new Map());
      const history = webResume.get(session);
      if (active.ended) history.delete(id);
      else history.set(id, at);
      return;
    }
    const write = session.api(`/api/media/${id}/progress`, {
      method: "PUT", body: { pos: Math.min(at, d), duration: d }, keepalive: true,
    }).then((saved) => {
      if (saved?.stop && S.owner?.session === session && S.owner.id === id) { leaveRoom(); active.pause(); showError(saved.stop, true); }
      if (final && session.isCurrent()) window.dispatchEvent(new Event("nerdflix:progress-saved"));
    }).catch(() => {});
    if (final) {
      globalThis.nerdflixProgressPending = write;
      void write.finally(() => {
        if (globalThis.nerdflixProgressPending === write) delete globalThis.nerdflixProgressPending;
      });
    }
  }

  // ---- video events -----------------------------------------------------------------------
  for (const v of [video, castVid]) {
    v.addEventListener("timeupdate", () => { if (v === active) { tick(); countListen(); } });
    v.addEventListener("play", () => { if (v === active) { setPlayIcon(true); hideRecs(); roomPressed(); } });
    v.addEventListener("pause", () => { if (v === active) { setPlayIcon(false); roomPressed(); root.classList.add("awake"); saveProgress(); clearTimeout(recTimer); if (!v.ended) recTimer = setTimeout(() => v.paused && showRecs(), 1500); } });
    v.addEventListener("waiting", () => v === active && (spinner.hidden = false));
    v.addEventListener("playing", () => (spinner.hidden = true));
    // Phone app: tell the native shell when something is playing so it can keep the app alive in the background.
    for (const ev of ["play", "pause", "ended"]) v.addEventListener(ev, () => { if (v === active) try { window.HmpAndroid?.playing(!v.paused && !v.ended); } catch { /* not the phone app */ } });
    v.addEventListener("ended", () => { if (v !== active || !S.owner) return; if (S.channel?.live) return load(0); if (S.channel) return tune(S.channel.id, S.channel.ids, S.owner.session); saveProgress(true); if (S.sleep?.min === -2) { setSleep(0); setPlayIcon(false); } else if (upNext()) playNext(); else { setPlayIcon(false); showRecs(); } });
  }
  // seek-bar preview: hover/drag shows the sprite-sheet frame for that time (server builds the sheet on first ask; no sheet = time only)
  let tipX = null;
  const activeTrick = (trick) => trick === S.trick && trick.owner === S.owner;
  const drawTip = () => {
    if (tipX === null) return;
    const r = seekBar.getBoundingClientRect(), f = Math.min(1, Math.max(0, (tipX - r.left) / r.width)), t = f * total();
    const trick = S.trick, tp = trick?.objectUrl && activeTrick(trick) ? trick.sheet : null;
    tip.hidden = !total(); if (tip.hidden) return;
    tip.lastChild.textContent = fmtClock(t);
    const img = tip.firstChild; img.hidden = !tp;
    if (tp) {
      const i = Math.min(tp.count - 1, Math.floor(t / tp.interval));
      Object.assign(img.style, { width: tp.w + "px", height: tp.h + "px", backgroundImage: `url(${trick.objectUrl})`, backgroundPosition: `-${(i % tp.cols) * tp.w}px -${Math.floor(i / tp.cols) * tp.h}px` });
    }
    const half = tip.offsetWidth / 2, bx = bar.getBoundingClientRect().left;
    tip.style.left = Math.min(bar.clientWidth - half, Math.max(half, tipX - bx)) + "px";
  };
  const clearTrick = () => {
    const trick = S.trick;
    S.trick = null;
    tipX = null;
    tip.hidden = true;
    tip.firstChild.style.backgroundImage = "";
    if (!trick) return;
    trick.abort.abort();
    clearTimeout(trick.timer);
    if (trick.objectUrl) URL.revokeObjectURL(trick.objectUrl);
  };
  const loadTrickImage = async (trick) => {
    if (!activeTrick(trick) || !trick.sheet || trick.requested) return;
    trick.requested = true;
    try {
      const response = await fetch(trick.owner.session.url(trick.sheet.url), { signal: trick.abort.signal, redirect: "error" });
      if (response.status === 401 && !trick.renewed) {
        await response.body?.cancel();
        if (!activeTrick(trick)) return;
        trick.renewed = true;
        trick.sheet = null;
        void loadTrick(trick);
        return;
      }
      if (!response.ok) return;
      const image = await response.blob();
      if (!activeTrick(trick)) return;
      trick.objectUrl = URL.createObjectURL(image);
      drawTip();
    } catch { /* Keep the time visible if the preview is unavailable. */ }
  };
  const loadTrick = async (trick, tries = 0) => {
    if (!activeTrick(trick)) return;
    try {
      const sheet = await trick.owner.session.api(`/api/media/${trick.id}/trickplay`, { signal: trick.abort.signal });
      if (!activeTrick(trick)) return;
      if (sheet.status === "ready") {
        trick.sheet = sheet;
        trick.requested = false;
        if (tipX !== null) void loadTrickImage(trick);
      } else if (sheet.status === "pending" && tries < 60) {
        trick.timer = setTimeout(() => loadTrick(trick, tries + 1), 5000);
      }
    } catch {}
  };
  seekBar.addEventListener("pointermove", (e) => {
    tipX = e.clientX;
    drawTip();
    if (!tip.hidden && S.trick) void loadTrickImage(S.trick);
  });
  seekBar.addEventListener("pointerleave", () => { tipX = null; tip.hidden = true; });
  seekBar.addEventListener("input", () => { cur.textContent = fmtClock((seekBar.value / 1000) * total()); });
  seekBar.addEventListener("change", () => seekTo((seekBar.value / 1000) * total()));
  video.addEventListener("volumechange", syncVol);
  window.addEventListener("pagehide", () => { saveProgress(); if (S.owner) stopSession(S.owner.session, S.pb?.sid); });
  document.addEventListener("keydown", (e) => {
    if (S.mode !== "full" || /input|textarea|select/i.test(e.target.tagName) && e.target.type !== "range") return;
    if (e.ctrlKey || e.metaKey || e.altKey) return; // browser shortcuts (Ctrl+L, Alt+Left, Ctrl+F) stay the browser's
    const k = e.key;
    if (k === " " || k === "k") toggle(); else if (k === "ArrowLeft") seekTo(pos() - 10); else if (k === "ArrowRight") seekTo(pos() + 10);
    else if (S.channel && (k === "PageUp" || k === "PageDown")) chStep(k === "PageUp" ? 1 : -1);
    else if (S.channel && (k === "Backspace" || k === "l")) lastCh(); else if (S.channel && (k === "i" || k === "I")) showInfo(); else if (S.channel && (k === "g" || k === "G")) toggleGuide(); else if (S.channel && (k === "v" || k === "V")) favToggle(); else if (S.channel && (k === "z" || k === "Z")) zapToggle();
    else if (S.channel && /^\d$/.test(k)) numKey(k); else if (S.channel && nbuf && k === "Enter") numDone();
    else if (k === "f") toggleFull(); else if (k === "m") { video.muted = !video.muted; } else if (k === "Escape" && !document.fullscreenElement) setMode("mini");
    else return;
    e.preventDefault(); wake();
  });
  // OS media keys, lock-screen and the desktop shell's keys all arrive through the Media Session API.
  if ("mediaSession" in navigator) {
    const ms = navigator.mediaSession, on = (a, f) => { try { ms.setActionHandler(a, f); } catch { /* action not supported */ } };
    on("play", () => active.play().catch(() => {})); on("pause", () => active.pause());
    on("nexttrack", () => playNext());
    on("seekbackward", (d) => !S.channel?.live && seekTo(Math.max(0, pos() - (d.seekOffset || 10))));
    on("seekforward", (d) => !S.channel?.live && seekTo(pos() + (d.seekOffset || 10)));
    on("seekto", (d) => !S.channel?.live && seekTo(d.seekTime));
    on("previoustrack", () => (S.qi > 0 && S.owner ? start(S.queue[S.qi - 1], { queue: S.queue, index: S.qi - 1, fresh: true, session: S.owner.session }) : seekTo(0)));
  }
  const toggleFull = () => (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen?.());
  // Phones: a film in fullscreen turns the screen to landscape (where the browser allows it); leaving fullscreen frees it again.
  document.addEventListener("fullscreenchange", () => {
    if (!matchMedia("(hover: none)").matches) return;
    if (document.fullscreenElement) { if (S.item?.type !== "track") screen.orientation?.lock?.("landscape").catch(() => {}); } else screen.orientation?.unlock?.();
  });

  // ---- cast ------------------------------------------------------------------------------------
  // Chrome only opens the device picker while the tap that asked for it is still "fresh" (~5 s), and the cast stream has to be requested first.
  // So the first tap prepares the stream; if the picker is refused, the stream stays ready and a second tap opens it at once.
  function clearCast() {
    S.cast?.listeners.abort();
    clearTimeout(S.cast?.timer);
    S.cast = null;
    if (S.nativeCast) {
      const mediaId = S.nativeCast.owner.id;
      S.nativeCast = null;
      window.NerdflixCast?.postMessage(JSON.stringify({ action: "stop", mediaId }));
    }
    active = video;
  }

  const canCast = () => remoteState().media?.kind === "media" &&
    !!(window.NerdflixCast?.postMessage || castVid.remote?.prompt);
  const canAirPlay = () => remoteState().media?.kind === "media" && !S.owner.offline &&
    active === video && typeof video.webkitShowPlaybackTargetPicker === "function";

  function showAirPlayPicker() {
    if (!canAirPlay()) throw Error("Start a library title in Safari to use AirPlay.");
    video.webkitShowPlaybackTargetPicker();
  }

  async function startCast() {
    if (!canCast() || S.cast?.pending) return;
    if (window.NerdflixCast?.postMessage) {
      if (S.nativeCast?.connected) {
        window.NerdflixCast.postMessage(JSON.stringify({ action: "controls", mediaId: S.nativeCast.owner.id }));
        return;
      }
      if (S.nativeCast) return;
      const { media, title } = remoteState();
      S.nativeCast = { owner: S.owner, wasPlaying: !video.paused };
      window.NerdflixCast.postMessage(JSON.stringify({ action: "start", mediaId: media.id, positionSeconds: media.start, title, posterUrl: img(S.item.poster, "w342") }));
      return;
    }
    if (!S.cast) {
      const cast = S.cast = { start: pos(), wasPlaying: !active.paused, listeners: new AbortController() };
      const signal = cast.listeners.signal;
      castVid.remote.addEventListener("connect", () => {
        clearTimeout(cast.timer);
        cast.connected = true;
        if (cast.wasPlaying) castVid.play().catch(() => {});
        toast("Casting");
      }, { signal });
      castVid.remote.addEventListener("disconnect", () => { if (cast.connected) void endCast(); }, { signal });
    }
    const cast = S.cast;
    cast.pending = true;
    clearTimeout(cast.timer);
    try {
      if (!castVid.getAttribute("src")) {
        S.wasPlaying = false;
        video.pause();
        await load(cast.start);
        if (S.cast !== cast) return;
        if (!castVid.getAttribute("src")) throw new Error("Could not prepare the cast stream.");
      }
      await castVid.remote.prompt();
    } catch (e) {
      if (S.cast !== cast || cast.connected) return;
      if (castVid.getAttribute("src") && e?.name === "NotAllowedError") {
        toast("Cast is ready. Open Connect to TV and choose Cast again.");
        cast.timer = setTimeout(() => { if (S.cast === cast && !cast.connected) void endCast(); }, 15000);
        return;
      }
      if (e?.name !== "AbortError") toast(e?.name === "NotSupportedError" || e?.name === "InvalidStateError" ? "This browser cannot cast this video." : "Cast failed: " + (e?.message || e));
      await endCast();
    } finally {
      cast.pending = false;
    }
  }

  async function endCast() {
    const at = S.cast.connected ? pos() : S.cast.start;
    const wasPlaying = S.cast.connected ? !active.paused : S.cast.wasPlaying;
    clearCast();
    castVid.pause();
    S.wasPlaying = wasPlaying;
    await load(at);
  }

  window.addEventListener("nerdflix-cast-state", async ({ detail }) => {
    const cast = S.nativeCast;
    if (!cast || cast.owner !== S.owner || !ownsPlayback(cast.owner.session) || detail?.mediaId !== cast.owner.id) return;
    if (detail.state === "connected") {
      cast.connected = true;
      cast.wasPlaying = !video.paused;
      video.pause();
      return;
    }
    if (!["ended", "cancelled", "error"].includes(detail.state)) return;
    S.nativeCast = null;
    if (detail.state === "error") toast("Could not cast this title");
    if (!cast.connected) return;
    if (detail.completed) {
      close(total());
      return;
    }
    if (Number.isFinite(detail.positionSeconds) && detail.positionSeconds >= 0) {
      saveProgress(true, detail.positionSeconds);
      await seekTo(detail.positionSeconds);
    }
    if (cast.wasPlaying && S.owner === cast.owner && ownsPlayback(cast.owner.session)) active.play().catch(() => {});
  });

  // ---- public ------------------------------------------------------------------------------------
  async function start(item, { queue = [], index = 0, fresh = false, from, channel = null, session = captureSession(), throwOnError = false } = {}) {
    S.tuneRequest = null;
    if (S.owner) {
      saveProgress(true);
      if (S.owner.session !== session || S.item?.type !== item.type && (S.item?.type === "web" || item.type === "web")) {
        stopSession(S.owner.session, S.pb?.sid);
        S.pb = null;
      }
    }
    const owner = Object.freeze({ session, kind: item.type, id: item.id, offline: item.offline ? offlineOwner(session) : null });
    S.owner = owner;
    clearTrick();
    clearInterval(nextTimer); nextCard.hidden = true; hideRecs(); S.similar = [];
    if (channel && S.channel && channel !== S.channel) channel.prev = S.channel.id !== channel.id ? S.channel.id : S.channel.prev; // remembered for the Last button
    if (S.favSession !== session) {
      S.favSession = session;
      S.favs = null;
      S.favsLoading = false;
      S.zapMode = "all";
      songs.clear();
    }
    S.channel = channel;
    S.mirror = item.mirror || 0;
    chBtns.hidden = !channel;
    if (channel && !S.favs && !S.favsLoading) {
      S.favsLoading = true;
      session.api("/api/tv/favs").then((f) => {
        if (S.favSession === session) { S.favs = new Set(f); syncFav(); }
      }).finally(() => {
        if (S.favSession === session) S.favsLoading = false;
      }).catch(() => {});
    }
    drawStrip(); showInfo(); syncFav(); startOverBtn.hidden = !!channel?.live; seekBar.disabled = !!channel?.live; S.item = item; S.queue = queue; S.qi = index; S.subIdx = undefined; S.burn = undefined; S.audioIndex = undefined; S.next = null; S.markers = []; clearCast();
    scrob = { startedAt: Date.now(), played: 0, last: null, sent: false };
    title.textContent = item.title;
    sub.textContent = channel ? channel.label : item.type === "episode" ? epLabel(item) : item.type === "track" ? [item.artist, item.album].filter(Boolean).join(" — ") : item.year ?? "";
    root.classList.toggle("audio", item.type === "track" || !!channel?.radio); viz.poke();
    const artwork = item.type === "web" ? (/^\/api\/webart\/w\d+\.img$/.test(item.poster || "") ? item.poster : null) :
      (item.backdrop || item.poster) && img(item.backdrop || item.poster, "w780");
    root.style.setProperty("--bd", artwork ? `url("${artwork}")` : "none");
    setMode("full"); wake();
    if ("mediaSession" in navigator && window.MediaMetadata) {
      navigator.mediaSession.metadata = new MediaMetadata({ title: item.title, artist: item.artist || "",
        album: item.album || "", artwork: artwork ? [{ src: artwork }] : [] });
    }
    S.wasPlaying = true;
    if (S.sleep?.min === -1) setSleep(0); // a timer in minutes runs on into the next episode or song
    if (S.room && !canShare()) leaveRoom();
    S.chapters = []; S.lyrics = null; lyrIdx = -2; lyr.hidden = true;
    if (item.type === "track") session.api(`/api/media/${item.id}/lyrics`).then((l) => { if (S.owner === owner) S.lyrics = l; }).catch(() => {});
    if (!["track", "web"].includes(item.type) && !item.offline && !channel) {
      S.trick = { id: item.id, owner, abort: new AbortController() };
      void loadTrick(S.trick);
    }
    if (item.type === "track") session.api(`/api/media/${item.id}/chapters`).then((c) => { if (S.owner === owner) S.chapters = c; }).catch(() => {});
    if (!channel?.live && item.type !== "web") session.api(`/api/media/${item.id}`).then((d) => {
      if (S.owner === owner) { S.markers = d.markers; S.similar = d.similar ?? []; }
    }).catch(() => {});
    if (item.type === "episode" && !queue.length) session.api(`/api/media/${item.id}/next`).then((n) => { if (S.owner === owner) S.next = n; }).catch(() => {});
    const resume = from ?? (!fresh && item.type === "web" ? webResume.get(session)?.get(item.id) ?? 0 :
      !fresh && item.progress?.resumable ? item.progress.pos : 0);
    if (S.room && item.id !== S.room.mediaId) void pushRoom({ mediaId: item.id, pos: resume, paused: false });
    await load(resume, { throwOnError });
  }

  // ---- previous / next channel strip (full view of live TV, radio and library channels): logo, number and what is on now ----
  // Info banner on a channel change (and the I key): logo, number, now with a progress bar, next, clock; fades after 4 s.
  let itimer = 0;
  function showInfo() {
    clearTimeout(itimer); chInfo.classList.remove("on");
    const c = S.channel, x = c?.list?.[c.ids.indexOf(c.id)];
    if (!x) return;
    const t = Date.now(), sl = (x.slots || []).map((s) => ({ a: s.start, b: s.stop ?? s.end, n: s.title ?? s.item?.title ?? "" }));
    const now = sl.find((s) => s.a <= t && t < s.b), next = sl.find((s) => s.a >= (now ? now.b : t)), hm = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    chInfo.replaceChildren(
      x.logo ? h("img", { src: x.logo, alt: "", referrerPolicy: "no-referrer" }) : h("span", { class: "lg" }, (x.name || "?").slice(0, 1)),
      h("div", { class: "ci" }, h("small", null, `CH ${x.label || x.number || ""} · ${x.name || ""}`),
        h("strong", null, now?.n || x.group || "Live"),
        now ? h("div", { class: "cbar" }, h("i", { style: { width: Math.min(100, ((t - now.a) / (now.b - now.a)) * 100) + "%" } })) : null,
        now ? h("small", null, `${hm(now.a)} – ${hm(now.b)}`) : null,
        next ? h("em", null, `Next ${hm(next.a)}  ${next.n}`) : null),
      h("time", null, hm(t)));
    requestAnimationFrame(() => chInfo.classList.add("on"));
    itimer = setTimeout(() => chInfo.classList.remove("on"), 4000);
  }
  const songs = new Map(); // radio station id -> song title (ICY), probed only for the two neighbours
  const chNow = (x) => { const t = Date.now(), s = x.slots?.find((s) => s.start <= t && t < (s.stop ?? s.end)); return songs.get(x.id) || s?.title || s?.item?.title || x.group || ""; };
  function drawStrip() {
    const c = S.channel, n = c?.list?.length || 0;
    chStrip.hidden = n < 2;
    if (chStrip.hidden) return;
    const L = zapList(), p = L.indexOf(c.ids.indexOf(c.id)), { session } = S.owner;
    chStrip.replaceChildren(...[-1, 1].map((d) => {
      const x = c.list[L[(p + d + L.length) % L.length]];
      if (/^radio/i.test(x.group || "") && !songs.has(x.id)) { songs.set(x.id, ""); session.api(`/api/live/channels/${x.id}/nowplaying`).then((r) => { if (r?.title && S.favSession === session) { songs.set(x.id, r.title); if (S.channel === c) drawStrip(); } }).catch(() => {}); }
      return h("button", { class: "chn " + (d < 0 ? "prev" : "next"), title: d < 0 ? "Previous channel (Page Down)" : "Next channel (Page Up)", onclick: () => chStep(d) },
        d < 0 ? h("span", { class: "ar" }, "‹") : null,
        x.logo ? h("img", { src: x.logo, alt: "", referrerPolicy: "no-referrer" }) : h("span", { class: "lg" }, (x.name || "?").slice(0, 1)),
        h("span", { class: "ct" }, h("small", null, `CH ${x.number ?? ""}`.trim()), h("strong", null, x.name || ""), h("em", null, chNow(x))),
        d > 0 ? h("span", { class: "ar" }, "›") : null);
    }));
  }

  // ---- live channel: join the schedule at the current offset; when a programme ends, join again (stays in sync with the clock) ----
  async function tune(id, ids, session = captureSession(), throwOnError = false) {
    const pending = {};
    S.tuneRequest = pending;
    try {
      const n = await session.api(`/api/tv/now/${id}`);
      if (S.tuneRequest !== pending) return;
      const channel = { id, ids, label: `CH ${n.channel.number} · ${n.channel.name}` };
      await start(n.now.item, { from: n.now.offset, fresh: true, channel, session, throwOnError });
      const g = await session.api(`/api/tv/guide?at=${Date.now()}&hours=1`).catch(() => []), by = new Map(g.map((r) => [r.id, r]));
      if (S.channel === channel) { channel.list = ids.map((i) => by.get(i) || { id: i }); drawStrip(); showInfo(); }
    } catch (e) {
      if (S.tuneRequest === pending) { errBox.hidden = false; errBox.textContent = e.message; }
      if (throwOnError) throw e;
    }
  }
  // ---- live TV (HDHomeRun / IPTV): no seeking, no history; `list` is the channel list CH+/CH- walks through ----
  const tuneLive = (ch, list, session = captureSession(), throwOnError = false) => start({ id: "live" + ch.id, title: ch.name, type: "live" }, { from: 0, fresh: true, session, throwOnError, channel: { id: ch.id, ids: list.map((c) => c.id), list, live: true, publicUrl: ch.publicUrl, label: `CH ${ch.number} · LIVE`, radio: /^radio/i.test(ch.group || "") } });
  const chGo = (i, throwOnError) => {
    const c = S.channel, { session } = S.owner;
    return c.live ? tuneLive(c.list[i], c.list, session, throwOnError) : tune(c.ids[i], c.ids, session, throwOnError);
  };
  const chStep = (d, throwOnError) => {
    const c = S.channel; if (!c || !c.ids.length) return;
    const L = zapList(), p = L.indexOf(c.ids.indexOf(c.id));
    return chGo(L[(p + d + L.length) % L.length], throwOnError);
  };
  const chKey = (c, i) => (c.live ? "l" : "t") + c.ids[i];
  const zapList = () => {
    const c = S.channel;
    return zapIndexes(c.ids, c.id, (i) => chKey(c, i), S.favs, currentMode(), c.list);
  };
  const modes = () => zapModes(S.channel?.live ? S.channel.list : null, S.favs);
  const currentMode = () => modes().includes(S.zapMode) ? S.zapMode : "all";
  const syncFav = () => {
    const c = S.channel;
    favBtn.classList.toggle("on", !!(c && S.favs?.has(chKey(c, c.ids.indexOf(c.id)))));
    zapBtn.textContent = "Zap: " + currentMode().replace(/^group:/, "");
  };
  function favToggle() {
    const c = S.channel; if (!c || !S.favs) return;
    const k = chKey(c, c.ids.indexOf(c.id)), on = !S.favs.has(k);
    on ? S.favs.add(k) : S.favs.delete(k);
    S.owner.session.api("/api/tv/favs", { method: "PUT", body: [...S.favs] }).catch(() => {});
    syncFav(); toast(on ? "Added to favourites" : "Removed from favourites");
  }
  function zapToggle() {
    const options = modes();
    if (options.length === 1) { toast("No groups or favourites yet. Press ★ on a channel first"); return; }
    S.zapMode = options[(options.indexOf(currentMode()) + 1) % options.length];
    syncFav(); drawStrip(); toast(zapBtn.textContent);

  }
  // Channel list over the video while watching (Guide button / G): arrows move, Enter tunes, Esc closes.
  function toggleGuide(open = gde.hidden) {
    const c = S.channel;
    if (!open || !c?.list) { gde.hidden = true; return; }
    const t = Date.now();
    gde.replaceChildren(h("h3", null, "Channels"), ...c.list.map((x, i) => {
      const sl = (x.slots || []).find((s) => s.start <= t && t < (s.stop ?? s.end));
      return h("button", { class: "mg" + (c.ids[i] === c.id ? " cur" : ""), onclick: () => { gde.hidden = true; if (c.ids[i] !== c.id) chGo(i); } },
        x.logo ? h("img", { src: x.logo, alt: "", loading: "lazy", referrerPolicy: "no-referrer" }) : h("span", { class: "lg" }, (x.name || "?").slice(0, 1)),
        h("span", { class: "mn" }, x.label || x.number || ""), h("span", { class: "mt" }, h("strong", null, x.name || ""), h("em", null, songs.get(x.id) || sl?.title || sl?.item?.title || x.group || "")));
    }));
    gde.hidden = false; const cur = gde.querySelector(".cur") || gde.querySelector("button"); cur?.focus(); cur?.scrollIntoView({ block: "center" });
  }
  gde.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { const b = [...gde.querySelectorAll("button")], i = b.indexOf(document.activeElement); b[(i + (e.key === "ArrowDown" ? 1 : -1) + b.length) % b.length]?.focus(); }
    else if (e.key === "Escape" || e.key === "g" || e.key === "G") toggleGuide(false); else return;
    e.preventDefault(); e.stopPropagation();
  });
  const lastCh = () => { const c = S.channel, i = c?.prev != null ? c.ids.indexOf(c.prev) : -1; if (i >= 0) chGo(i); };
  // Number keys: type 2 4 1 (or 2 . 1) and the channel numbered 241 (or labelled 2.1) is tuned after a short pause; Enter tunes at once.
  let nbuf = "", ntimer = 0;
  const numDone = () => {
    clearTimeout(ntimer); const b = nbuf; nbuf = ""; chNum.hidden = true;
    const c = S.channel, i = channelByNumber(c?.list, b, c?.prev);
    if (i >= 0 && c.ids[i] !== c.id) chGo(i); else if (b) { chNum.textContent = "No channel " + b; chNum.hidden = false; ntimer = setTimeout(() => { chNum.hidden = true; }, 1200); }
  };
  const numKey = (d) => { nbuf = (nbuf + d).slice(-4); chNum.textContent = nbuf; chNum.hidden = false; clearTimeout(ntimer); ntimer = setTimeout(numDone, 1500); };
  const startOver = () => S.channel && S.item && start(S.item, { from: 0, fresh: true, channel: S.channel, session: S.owner.session });

  function close(at) {
    saveProgress(true, Number.isFinite(at) ? at : pos());
    setSleep(0); leaveRoom();
    clearTrick();
    clearInterval(nextTimer);
    if (S.owner) stopSession(S.owner.session, S.pb?.sid);
    S.loadSeq = (S.loadSeq || 0) + 1;
    clearCast();
    S.item = null; S.owner = null; S.loadedOwner = null; S.pb = null; S.channel = null; S.tuneRequest = null;
    teardownMedia();
    if (document.fullscreenElement) document.exitFullscreen();
    setMode("hidden");
  }
  bus.addEventListener("tokenchange", () => {
    if (S.owner) close();
    S.tuneRequest = null;
    S.favSession = null;
    S.favs = null;
    S.favsLoading = false;
    songs.clear();
  });

  const validId = (id) => Number.isSafeInteger(id) && id > 0;
  const currentLibrary = (session) => !!getToken() && session === captureSession() && session.isCurrent();
  const ownsPlayback = (session) => currentLibrary(session) && S.owner?.session === session && !S.owner.offline;
  const tracks = (list = []) => list.filter((track) => Number.isInteger(track.index) && typeof track.label === "string")
    .map(({ index, label }) => ({ index, label }));

  function remoteState() {
    if (!ownsPlayback(captureSession()) || S.loadedOwner !== S.owner || !errBox.hidden) return {};
    const kind = S.channel?.live ? "live" : S.item.type === "web" ? "web" : "media";
    const id = kind === "live" ? S.channel.id : kind === "web" ? Number(String(S.item.id).slice(1)) : S.item.id;
    if (!validId(id)) return {};
    const position = pos(), duration = total();
    return {
      title: S.item.title, position, duration: Number.isFinite(duration) ? duration : 0,
      paused: active.paused, volume: active.muted ? 0 : active.volume,
      media: { kind, id, start: position },
      audio: tracks(S.pb?.audio), subtitles: tracks([...(S.pb?.subtitles || []), ...(S.pb?.bitmapSubtitles || [])]),
    };
  }

  async function remoteCommand({ action, media, value }, session) {
    if (!currentLibrary(session)) throw new Error("The selected library or profile changed");
    const strict = { throwOnError: true };
    if (action === "play") {
      if (!media || !validId(media.id) || !["media", "web", "live"].includes(media.kind)) throw new Error("Invalid media");
      const { id, kind } = media;
      const from = media.start ?? 0;
      if (!Number.isFinite(from) || from < 0) throw new Error("Invalid start position");
      if (kind === "live") {
        const guide = await session.action("/api/live/guide?hours=1");
        const channel = guide.channels.find((c) => c.id === id);
        const list = channel ? guide.channels : (await session.action(`/api/live/guide?hours=1&ids=${id}`)).channels;
        if (!currentLibrary(session)) throw new Error("The selected library or profile changed");
        const selected = channel || list.find(c => c.id === id);
        if (!selected) throw new Error("Channel unavailable");
        return tuneLive(selected, list, session, true);
      }
      const item = await session.action(kind === "web" ? `/api/web/w${id}` : `/api/media/${id}`);
      if (!currentLibrary(session)) throw new Error("The selected library or profile changed");
      if (kind === "web" && (item.canPlay === false || !item.servers?.length)) throw new Error("Web video unavailable");
      return start(kind === "web" ? { ...item, type: "web", mirror: 0 } : item, { from, fresh: true, session, ...strict });
    }
    if (!ownsPlayback(session) || S.loadedOwner !== S.owner || !errBox.hidden) throw new Error("No active library playback");
    switch (action) {
      case "pause": return active.pause();
      case "resume": return active.play();
      case "stop": return close();
      case "seek":
        if (S.channel?.live || !Number.isFinite(value) || value < 0) throw new Error("Invalid seek position");
        return seekTo(value, strict);
      case "volume":
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error("Invalid volume");
        video.volume = active.volume = value;
        video.muted = active.muted = false;
        vol.value = value;
        syncVol();
        return;
      case "audio":
        if (!S.pb.audio.some((track) => track.index === value)) throw new Error("Audio track unavailable");
        return restartAt(pos(), { audioIndex: value, ...strict });
      case "subtitle": {
        const text = S.pb.subtitles.some((track) => track.index === value);
        const bitmap = S.pb.bitmapSubtitles?.some((track) => track.index === value);
        if (value !== -1 && !text && !bitmap) throw new Error("Subtitle track unavailable");
        const burn = bitmap ? value : undefined, reload = burn !== S.burn;
        S.subIdx = text ? value : -1;
        S.burn = burn;
        if (reload) return restartAt(pos(), strict);
        applySub();
        return;
      }
      case "channel":
        if (!S.channel || (value !== -1 && value !== 1)) throw new Error("Channel change unavailable");
        return chStep(value, true);
      default: throw new Error("Unsupported remote command");
    }
  }

  return { start, joinRoom, tune, tuneLive, close, setMode, canCast, startCast, canAirPlay, showAirPlayPicker, remoteState, remoteCommand, get item() { return S.item; }, get mode() { return S.mode; }, get pos() { return S.item ? pos() : 0; } };
}
