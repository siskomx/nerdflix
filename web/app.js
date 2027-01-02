// Views + router. Hash routes: #/ #/movies #/shows #/show/:key #/music #/album/:key #/title/:id #/search/:q #/watchlist #/settings
import { setupConnect } from "./connect.js";
import { canBrowse, dockPanel, loadNavigation, markDock, menuLayout, navigationPanel } from "./navigation.js";
import { featured, homeItems, homeRows } from "./home.js";
import { allLibraries, approveLibrary, libraryLinkAllowed, manageLinkedServers } from "./library-links.js";
import { browserBatch } from "./library-engine.js";
import { devicePanels, deviceToken, firstFilms, onDevice, startTray, welcome } from "./device-os.js";
import { askLangs, browserPanel, languagesPanel, vpnPanel } from "./profile-tools.js";
import { loadProfileLook, profileLook, updateProfileLook } from "./profile-state.js";
import { copyServersPanel, webVideo, webSourcesPanel } from "./webvideo.js";
import { deviceLibrary } from "./device-library.js";
import { eqState, levelingOn, setEq, setLeveling } from "./audiofx.js";
import { BANDS, PRESETS, simpleToBands } from "./eq.js";
import { api, bus, captureSession, getToken, setToken, getProfile, setProfile, img, fmtDur, fmtBytes, fmtClock, epLabel, langName } from "./api.js";
import { h, icon, btn, toast, card, rail, dropdown, skeleton, empty, tintOf, coverflow } from "./ui.js";
import * as offline from "./offline.js";
import { attachLiveTransport, isLiveTransport, liveTransport, loadHls } from "./live-ts.js";
import { guideFavourites } from "./tv-favourites.js";
import { createPlayer } from "./player.js";
import { checkAlerts, joinTogether, subtitleDialog, subtitleProviderPanel, upcoming, voteButtons } from "./extras.js";
import { AVATARS, AVATAR_ART, defaultAvatar } from "./avatars.js";
// Admin only: moves the file (and its subtitles) to the trash, then removes the library entry. `after` runs once it is gone.
const deleteBtn = (d, after, session = captureSession()) => btn("Delete", "", async () => {
  if (!confirm(`Delete “${d.title}”? You can restore the file for 30 days from Settings → My libraries → Trash. Its watch history is lost.`)) return;
  try { await session.action("/api/media/" + d.id, { method: "DELETE" }); toast("Moved to trash"); if (session.isCurrent()) after(); } catch (e) { toast(e.message); }
});
const canManage = (me) => me?.kind === "admin" || me?.kind === "manager"; // library-content tools; security and infrastructure stay admin-only

const view = document.getElementById("view");
const searchBox = document.getElementById("search");
document.querySelector(".phone-browser").append(icon("globe", 22));
for (const link of document.querySelectorAll("#browse-shell nav [data-icon]")) link.prepend(icon(link.dataset.icon));

// The shared dimensions are TV-scale. Convert artwork corners to CSS pixels.
fetch(new URL("shared/design.json", import.meta.url)).then(response => response.json()).then(design => {
  const style = document.documentElement.style;
  for (const [token, color] of Object.entries(design.colors)) {
    if (/^#[0-9a-f]{6}$/i.test(color)) style.setProperty("--design-" + token, color);
  }
  style.setProperty("--design-radius", design.layout.radius * .625 + "px");
  style.setProperty("--design-landscape", design.artwork.landscape);
  style.setProperty("--design-poster", design.artwork.poster);
}).catch(() => {});

// QR code as an <svg> (vendored qrcode-generator, loaded the first time one is needed). Falls back to nothing if the script is blocked.
async function qrCode(text) {
  if (!window.qrcode) await new Promise((ok, bad) => document.head.append(Object.assign(document.createElement("script"), { src: "vendor/qrcode.js", onload: ok, onerror: bad })));
  const q = window.qrcode(0, "M");
  q.addData(text); q.make();
  return h("div", { class: "qr", role: "img", "aria-label": "QR code with the pairing link", innerHTML: q.createSvgTag({ cellSize: 5, margin: 2, scalable: true }) });
}
let librarian = false; // may this viewer change library content?
const player = createPlayer(document.getElementById("player"), { addSubtitles: () => librarian && subtitleDialog });
window.addEventListener("nerdflix:close-player", (event) => {
  if (event.detail?.mediaId && String(player.item?.id) !== event.detail.mediaId) return;
  event.preventDefault();
  player.close();
});
let chooseProfile = async () => {}; // set by profileSwitcher: the PIN-aware profile change, also used by the Who's watching page
let leave = null; // set by a view that holds a resource (the TV preview stream) to release when the route changes

// Image elements don't expose the HTTP status. Try a renewed URL once, while the same view and profile still own the request.
function showSignedImage(image, url, refresh) {
  const revision = routeRevision, profile = getProfile(), token = getToken();
  let retried = false;
  const current = () => image.onerror === retry && revision === routeRevision && profile === getProfile() && token === getToken();
  const retry = async () => {
    if (retried || !current()) return;
    retried = true;
    const fresh = await refresh().catch(() => null);
    if (current() && fresh && fresh !== url) image.src = fresh;
  };
  image.onerror = retry;
  image.src = url;
}

const play = (item, opts) => player.start(item, opts);
window.addEventListener("nerdflix:library-play", event => {
  const { item, action } = event.detail;
  play(item, { session: captureSession(), fresh: action !== "resume" });
});
// Sub-sections of Music (keeps the top menu short).
const subTabs = (list, on) => h("div", { class: "subtabs" }, list.map(([k, t]) => h("a", { href: "#/" + k, class: k === on ? "on" : "" }, t)));
const musicTabs = (on) => subTabs([["music", "Albums"], ["radio", "Live radio"], ["musicvideos", "Music videos"], ["homevideos", "Home videos"], ["podcasts", "Podcasts"]], on);
const videoTabs = (on) => subTabs([["movies", "Movies"], ["shows", "Shows"], ["web", "Add-ons"]], on);
const libraryTabs = (on) => subTabs([["photos", "Photos"], ["comics", "Comics"], ["games", "Games"]], on);
async function sideVideos(kind, title, catType, emptyText) {
  const cat = sessionStorage.getItem("hmp_cat_" + catType) || "";
  const list = await api(`/api/videos/${kind}` + (cat ? "?cat=" + cat : ""));
  return h("div", null, h("h1", null, "Music"), musicTabs(catType), catChips(catType, cat, (v) => { try { sessionStorage.setItem("hmp_cat_" + catType, v || ""); } catch { /* ignore */ } route(); }),
    list.length ? h("div", { class: "grid" }, list.map((i) => h("div", null,
      card({ ...i, type: "track" }, { onclick: (e) => { e.preventDefault(); play(i); } }),
      i.trackId ? btn("Play song", "", () => play({ ...i, id: i.trackId, type: "track", kind: "audio" })) : null))) : empty(emptyText));
}

// ---- auth gate ------------------------------------------------------------------------
async function signIn() {
  const root = document.getElementById("login");
  document.body.classList.add("signed-out");
  root.hidden = false;
  const tokenIn = h("input", { type: "password", placeholder: "Admin token", autocomplete: "off", "aria-label": "Admin token" });
  const msg = h("p", { class: "note", role: "status" });
  const adminStatus = h("p", { class: "note", role: "status" });
  const codeBox = h("div", { class: "code", hidden: true });
  const codeOnly = location.hash === "#/pair";
  const submit = async () => {
    adminStatus.textContent = "Signing in…";
    setToken(tokenIn.value.trim());
    try { await api("/api/me"); location.reload(); }
    catch { setToken(null); adminStatus.textContent = "That token was not accepted."; }
  };
  const pair = async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    msg.textContent = "Getting a pairing code…";
    try {
      const p = await api("/api/pair/start", { method: "POST", body: { name: navigator.userAgentData?.platform ? `Browser on ${navigator.userAgentData.platform}` : "Web browser" } });
      codeBox.hidden = false;
      const qr = codeOnly ? null : await qrCode(`${location.origin}/#/approve/${p.code}`).catch(() => null);
      const instructions = codeOnly
        ? "On the hosting device, open Pair a device and enter this code."
        : "Scan with a phone that is signed in, or open Pair a device on a signed-in device and enter this code.";
      codeBox.replaceChildren(h("div", { class: "big" }, p.code), qr, h("p", { class: "note" }, instructions));
      msg.textContent = "Waiting for approval…";
      const t = setInterval(async () => {
        const r = await api("/api/pair/poll", { method: "POST", body: { code: p.code, pollSecret: p.pollSecret } }).catch(() => ({ status: "expired" }));
        if (r.status === "approved" && r.token) {
          clearInterval(t);
          setToken(r.token);
          if (codeOnly) history.replaceState(history.state, "", "#/");
          location.reload();
        }
        else if (r.status === "expired" || r.status === "denied") { clearInterval(t); codeBox.hidden = true; button.disabled = false; msg.textContent = r.status === "denied" ? "Pairing was declined. Try again." : "Code expired. Try again."; }
      }, 2000);
    } catch (e) { msg.textContent = e.message; button.disabled = false; }
  };
  const pairButton = h("button", { class: "btn primary", type: "button", onclick: pair }, codeOnly ? "Get pairing code" : "Pair this device");
  if (codeOnly) {
    root.replaceChildren(h("div", { class: "login-card" }, h("h1", null, "Pair with Nerdflix"),
      h("p", null, "Ask the hosting device to approve this browser."),
      pairButton, codeBox, msg));
    return;
  }
  const invite = location.hash.match(/^#\/join\/([\w-]+)$/)?.[1];
  if (invite) {
    const nameIn = h("input", { type: "text", placeholder: "Name this device", "aria-label": "Device name", maxlength: 60, value: navigator.userAgentData?.platform ? `Browser on ${navigator.userAgentData.platform}` : "" });
    const join = async () => {
      try { const r = await api("/api/invites/redeem", { method: "POST", body: { code: invite, name: nameIn.value } }); setToken(r.token); location.hash = "#/"; location.reload(); }
      catch (e) { msg.textContent = e.message; }
    };
    root.replaceChildren(h("div", { class: "login-card" }, h("h1", null, "You're invited"), h("p", null, "Join this media server on this device."), nameIn, btn("Join", "primary", join), msg));
    return;
  }
  root.replaceChildren(h("div", { class: "login-card" }, h("h1", null, "Nerdflix"),
    h("p", null, "Use a signed-in device to approve this browser."),
    pairButton, codeBox, msg,
    onDevice() && btn("Sign in as the owner of this device", "", async () => { const token = await deviceToken(true); if (token) { setToken(token); location.reload(); } else toast("This device shows another server. Pair it instead."); }),
    h("section", { class: "login-admin" }, h("h2", null, "Admin sign-in"),
      h("p", { class: "note" }, "Setting up your server? Use the admin token from the server log."),
      tokenIn, btn("Sign in", "", submit), adminStatus)));
  tokenIn.addEventListener("keydown", (e) => e.key === "Enter" && submit());
}
bus.addEventListener("signout", signIn);

let reconnecting, waitingForSession = false, failedRoute = -1;
function watchConnection() {
  if (reconnecting || !getToken()) return;
  const session = captureSession();
  const retry = btn("Retry now", "", probe);
  const bar = h("aside", { class: "connection-status", role: "status" },
    h("span", null, `Reconnecting to ${location.host}…`), retry);
  document.body.append(bar);
  let timer, probeController;
  function clear() {
    clearTimeout(timer);
    probeController?.abort();
    bar.remove();
    window.removeEventListener("online", probe);
    reconnecting = null;
  }
  async function probe() {
    if (retry.disabled || !session.isCurrent()) return;
    clearTimeout(timer);
    retry.disabled = true;
    probeController = new AbortController();
    const timeout = setTimeout(() => probeController.abort(), 4500);
    try {
      const me = await session.api("/api/me", { signal: probeController.signal });
      if (!session.isCurrent()) return;
      clear();
      // Restore the signed-in UI after a cold offline start without reloading the player.
      if (waitingForSession) {
        waitingForSession = false;
        await profileSwitcher(me, session);
        const login = document.getElementById("login");
        if (login.hidden) toast("Server connected");
        else showSignedIn(me);
      } else if (!player.item && (failedRoute === routeRevision || location.hash === "#/tv")) route();
      else toast("Server connected");
    } catch {
      if (session.isCurrent() && bar.isConnected) timer = setTimeout(probe, 5000);
    } finally {
      clearTimeout(timeout);
      retry.disabled = false;
    }
  }
  reconnecting = clear;
  window.addEventListener("online", probe);
  timer = setTimeout(probe, 5000);
}
bus.addEventListener("offline", watchConnection);
for (const event of ["tokenchange", "profilechange", "signout"]) {
  bus.addEventListener(event, () => reconnecting?.());
}
window.addEventListener("pagehide", () => reconnecting?.());

// Only trusted native settings may start or expose a server. Remote pages can
// request the settings screen, never a folder grant or a network listener.
function hostSettingsButton(session) {
  if (typeof window.NerdflixHostSettings?.open !== "function") return null;
  return btn("Open device server settings", "primary", async () => {
    if (!session.isCurrent()) return;
    try { await window.NerdflixHostSettings.open(); }
    catch (error) { toast(error.message || "Could not open server settings"); }
  });
}

function serverSettings(allowed, host, session, setLeave) {
  const open = allowed ? hostSettingsButton(session) : null;
  const caps = host?.capabilities;
  return [h("section", { class: "panel" }, secHead("Current server"),
      h("div", { class: "server-status" }, h("strong", { class: "server-address" }, location.host),
        h("span", { class: "chip" }, "Connected")),
      h("p", { class: "note" }, caps ? "Hosted by a Nerdflix app." : "Connected to a Nerdflix server."),
      caps && h("dl", { class: "host-capabilities" },
        h("dt", null, "Play files directly"), h("dd", null, caps.directPlay ? "Available" : "Unavailable"),
        h("dt", null, "Convert video for playback"), h("dd", null, caps.transcode ? "Available" : "Unavailable"),
        h("dt", null, "Save changes to media"), h("dd", null, caps.writableMedia ? "Available" : "Unavailable"),
        h("dt", null, "Record live TV"), h("dd", null, caps.dvr ? "Available" : "Unavailable"))),
    open && h("section", { class: "panel" }, secHead("Hosting and sharing"),
      h("ul", { class: "host-options" },
        h("li", null, h("strong", null, "Connect to a server"), " to browse and play media already hosted elsewhere."),
        h("li", null, h("strong", null, "Host on your local network"), " to share folders with devices on the same network."),
        h("li", null, h("strong", null, "Share over a private mesh"), " to reach your server from devices on the same mesh network.")),
      open),
    allowed && manageLinkedServers(session, setLeave),
    !allowed && h("p", { class: "note" }, "Server linking and device hosting require an unlocked adult profile.")];
}

async function emptyLibrary(session, message, iconName) {
  const box = empty(message, null, iconName);
  const me = await session.api("/api/me").catch(() => null);
  if (!canManage(me) || me.profileKids !== false || me.locked !== false || !session.isCurrent()) return box;
  if (onDevice()) { box.append(firstFilms()); return box; }
  const embedded = await session.api("/api/host").then(host => !!host?.capabilities, () => false);
  if (!session.isCurrent()) return box;
  const action = embedded
    ? await libraryLinkAllowed(session, me) && hostSettingsButton(session)
    : h("a", { class: "btn primary", href: "#/settings/add-library" }, "Add library");
  if (action) box.append(h("div", { class: "empty-action" }, action));
  return box;
}

// ---- helpers -------------------------------------------------------------------------------
const rating = (r) => (r ? h("span", { class: "chip" }, "★ " + r.toFixed(1)) : null);
const chips = (...xs) => h("div", { class: "chips" }, xs.filter(Boolean).map((x) => (x instanceof Node ? x : h("span", { class: "chip" }, x))));
const secHead = (t) => h("h2", { class: "sec" }, t);
document.addEventListener("hmp:quick", (e) => {
  const { item, action, session } = e.detail;
  if (!session.isCurrent()) return;
  if (action === "play") play(item, { fresh: !item.progress?.resumable, session });
  else toggleWatchlist(item, null, session).catch((err) => toast(err.message));
});
async function toggleWatchlist(item, b, session) {
  const on = !item.watchlist;
  await session.action(`/api/watchlist/${item.id}`, { method: on ? "PUT" : "DELETE" });
  item.watchlist = on;
  if (session.isCurrent()) {
    b?.replaceChildren(icon(on ? "check" : "plus", 18), on ? "In watchlist" : "Watchlist");
    toast(on ? "Added to watchlist" : "Removed from watchlist");
  }
}

function playButtons(item, queue, session = captureSession()) {
  const p = item.progress;
  const resumable = item.presentation ? item.presentation.action === "resume" : p?.resumable && !p.watched;
  return h("div", { class: "actions" },
    btn(resumable ? (p ? `Resume ${fmtClock(p.pos)}` : "Resume") : p?.watched ? "Watch again" : "Play", "primary", () => session.isCurrent() && play(item, { session, queue, index: queue?.indexOf(item) ?? 0 }), "play"),
    resumable ? btn("Start over", "", () => session.isCurrent() && play(item, { session, fresh: true, queue, index: queue?.indexOf(item) ?? 0 })) : null);
}

// Save for offline (movies, episodes, tracks). Shows progress while the server prepares and the browser stores it.
function downloadBtn(item) {
  const owner = offline.currentOwner();
  if (!owner || !["movie", "episode", "track"].includes(item.type)) return null;
  const b = h("button", { class: "btn", type: "button" });
  const label = () => {
    const saved = offline.has(item, owner);
    b.replaceChildren(icon(saved ? "check" : "plus", 18), saved ? "Downloaded" : "Download");
    b.disabled = false;
  };
  b.onclick = async () => {
    if (offline.currentOwner() !== owner) return;
    if (offline.has(item, owner)) { await offline.remove(item, owner); toast("Download removed"); return label(); }
    b.disabled = true;
    try { await offline.download(item, (p) => { b.textContent = p === "preparing" ? "Preparing…" : Math.round(p * 100) + "%"; }, owner); toast("Saved for offline"); }
    catch (e) { toast(e.message); }
    label();
  };
  label();
  return b;
}

function watchlistBtn(item, session = captureSession()) {
  const b = h("button", { class: "btn", type: "button" }, icon(item.watchlist ? "check" : "plus", 18), item.watchlist ? "In watchlist" : "Watchlist");
  b.onclick = () => toggleWatchlist(item, b, session).catch((err) => toast(err.message));
  return b;
}

// Per-device display settings (localStorage; this device only).
const DISPLAY_DEFAULT = { continue: true, recent: true, movies: true, shows: true, history: true, homeCovers: false, grouped: true, zoom: 100, thumbs: "m", autoskip: false, theme: "default", accent: "" };
const localDisplay = () => { try { return { ...DISPLAY_DEFAULT, ...JSON.parse(localStorage.getItem("hmp_display") || "{}") }; } catch { return { ...DISPLAY_DEFAULT }; } };
const display = () => ({ ...localDisplay(), ...profileLook() });
const saveDisplay = (d) => {
  const local = localDisplay();
  const preferences = profileLook() ? { ...d, theme: local.theme, accent: local.accent, autoskip: local.autoskip } : d;
  try { localStorage.setItem("hmp_display", JSON.stringify(preferences)); } catch {}
  applyZoom();
};
function applyZoom() { const d = display(); document.body.style.zoom = d.zoom / 100; document.body.dataset.thumbs = d.thumbs; document.documentElement.dataset.theme = d.theme; document.documentElement.style.setProperty("--acc", /^#[0-9a-f]{6}$/i.test(d.accent) ? d.accent : ""); }
applyZoom();
window.addEventListener("nerdflix:profile-look", applyZoom);
function displayPanel(session) {
  const d = display();
  const check = (key, label) => h("label", { class: "chk" }, h("input", { type: "checkbox", checked: d[key], onchange: async (e) => {
    const input = e.currentTarget;
    const value = input.checked;
    try {
      if (key !== "autoskip" || !await updateProfileLook(session, { autoskip: value })) {
        if (session.isCurrent()) { d[key] = value; saveDisplay(d); }
      }
    } catch (error) { input.checked = !value; toast(error.message); }
  } }), label);
  const zoom = h("select", { "aria-label": "zoom", onchange: () => { d.zoom = +zoom.value; saveDisplay(d); } }, [80, 90, 100, 110, 125, 150].map((z) => h("option", { value: z }, z + "%")));
  zoom.value = d.zoom;
  const thumbs = h("select", { "aria-label": "Thumbnail size", onchange: () => { d.thumbs = thumbs.value; saveDisplay(d); } }, [["s", "Small"], ["m", "Medium"], ["l", "Large"], ["xl", "Extra large"]].map(([v, n]) => h("option", { value: v }, n)));
  thumbs.value = d.thumbs;
  const THEMES = [["default", "Nerdflix", "Charcoal with a red accent."], ["oled", "OLED", "Pure black. On an OLED screen the pixels are off."], ["light", "Light", "A light grey page, for a bright room."]];
  const SWATCHES = ["#d6343f", "#7c4dff", "#2f7df6", "#22b8cf", "#3bb54a", "#f59f00", "#f76707", "#e64980"];
  const pick = async (k, v) => {
    try {
      const supported = await updateProfileLook(session, { [k]: v });
      if (!session.isCurrent()) return;
      d[k] = v;
      if (!supported) saveDisplay(d);
      for (const b of document.querySelectorAll(".themes [data-v], .swatches [data-v]")) {
        b.classList.toggle("on", b.dataset.v === (b.closest(".themes") ? d.theme : d.accent));
      }
    } catch (error) { toast(error.message); }
  };
  const themes = h("div", { class: "themes" }, THEMES.map(([v, n, t]) => h("button", { class: "theme" + (d.theme === v ? " on" : ""), dataset: { v }, type: "button", onclick: () => pick("theme", v) }, h("span", { class: "tprev " + v }), h("strong", null, n), h("small", null, t))));
  const swatches = h("div", { class: "swatches" }, SWATCHES.map((c) => h("button", { class: "sw" + (d.accent === c ? " on" : ""), dataset: { v: c }, type: "button", style: { background: c }, "aria-label": "Accent " + c, onclick: () => pick("accent", c) })),
    h("input", { type: "color", "aria-label": "Custom accent", value: /^#[0-9a-f]{6}$/i.test(d.accent) ? d.accent : "#d6343f", onchange: (e) => pick("accent", e.target.value) }),
    h("button", { class: "btn pill", type: "button", onclick: () => pick("accent", "") }, "Reset"));
  return h("section", { class: "panel" }, secHead("Appearance and display"),
    h("div", { class: "setrow wrap" }, h("div", null, h("strong", null, "Theme"), h("p", { class: "note" }, "Choose an appearance for this profile.")), themes),
    h("div", { class: "setrow wrap" }, h("div", null, h("strong", null, "Accent colour"), h("p", { class: "note" }, "Buttons, highlights and the focus ring.")), swatches),
    h("div", { class: "setrow" }, h("div", null, h("strong", null, "TV cover carousel"), h("p", { class: "note" }, "Browse and play titles from Home. Swipe or use the arrow keys.")),
      h("div", { class: "actions" }, check("homeCovers", "On"))),
    h("div", { class: "setrow" }, h("div", null, h("strong", null, "Home rows"), h("p", { class: "note" }, "Choose which rows show on Home.")),
      h("div", { class: "actions" }, check("continue", "Continue watching"), check("recent", "Recently added"), check("movies", "Movies"), check("shows", "Shows"), check("history", "History"))),
    h("div", { class: "setrow" }, h("div", null, h("strong", null, "Group into rows"), h("p", { class: "note" }, "Off shows everything in one list.")), h("div", { class: "actions" }, check("grouped", "Rows"))),
    h("div", { class: "setrow" }, h("div", null, h("strong", null, "Thumbnail size"), h("p", { class: "note" }, "Size of posters and covers in grids and rows.")), h("div", { class: "actions" }, thumbs)),
    h("div", { class: "setrow" }, h("div", null, h("strong", null, "Auto-skip intros and credits"), h("p", { class: "note" }, "Skip them without pressing the button (credits jump to the next episode).")), h("div", { class: "actions" }, check("autoskip", "On"))),
    h("div", { class: "setrow" }, h("div", null, h("strong", null, "Display zoom")), h("div", { class: "actions" }, zoom)));
}

// Cover art over the placeholder icon; the image removes itself when the track has no art (404).
const artImg = (src) => h("img", { class: "art", src, alt: "", loading: "lazy", onerror: (e) => e.target.remove() });

// ---- views ---------------------------------------------------------------------------------
// "Add to playlist/collection" menu: lists the existing ones on open, plus a way to start a new one.
function playlistBtn(ids, base = "/api/playlists", label = "Add to playlist", noun = "Playlist", session = captureSession()) {
  const menu = h("div", { class: "menu", hidden: true });
  const trigger = btn(label, "", async () => {
    if (!menu.hidden) { menu.hidden = true; return; }
    if (!session.isCurrent()) return;
    try {
      const lists = await session.api(base);
      if (!session.isCurrent()) return;
      const add = async (id) => { menu.hidden = true; try { const r = await session.action(`${base}/${id}/items`, { method: "POST", body: { ids } }); toast(r.added ? `Added ${r.added}` : "Already in there"); } catch (e) { toast(e.message); } };
      menu.replaceChildren(...lists.map((p) => h("button", { class: "mi", type: "button", onclick: () => add(p.id) }, p.name)),
        h("button", { class: "mi", type: "button", onclick: async () => { const n = prompt(noun + " name"); if (!n?.trim()) return; try { add((await session.action(base, { method: "POST", body: { name: n } })).id); } catch (e) { toast(e.message); } } }, "New " + noun.toLowerCase() + "…"));
      menu.hidden = false;
    } catch (e) { toast(e.message); }
  });
  return h("div", { class: "dd" }, trigger, menu);
}

// Admin edit form: fields stay locked against rescans/refreshes; empty field = clear the edit. Poster is a TMDB image path (/abc.jpg).
async function editDialog(d, session) {
  if (!session.isCurrent()) return;
  const e = await session.api(`/api/media/${d.id}/edits`);
  if (!session.isCurrent()) return;
  const title = h("input", { value: e.title ?? d.title, "aria-label": "Title" }), year = h("input", { type: "number", value: e.year ?? d.year ?? "", "aria-label": "Year" }),
    ov = h("textarea", { rows: 5, "aria-label": "Overview" }, e.overview ?? d.overview ?? ""), poster = h("input", { value: e.poster ?? "", placeholder: "/abc123.jpg (TMDB image path)", "aria-label": "Poster path" }),
    into = h("input", { type: "number", placeholder: "Title id to merge into", "aria-label": "Merge into id" });
  const save = async (action, method, body, message) => {
    try {
      await session.action(`/api/media/${d.id}/${action}`, { method, body });
      dlg.close();
      if (session.isCurrent()) { if (message) toast(message); route(); }
    } catch (error) { toast(error.message); }
  };
  const dlg = h("dialog", { class: "editdlg" }, h("h2", null, "Edit details"),
    h("label", null, "Title", title), h("label", null, "Year", year), h("label", null, "Overview", ov), h("label", null, "Poster", poster),
    h("div", { class: "row" }, btn("Merge into", "", () => save("merge", "POST", { into: Number(into.value) })), into,
      btn("Split off", "", () => save("split", "POST"))),
    h("div", { class: "row" }, btn("Save", "primary", async () => {
      const body = { title: title.value.trim() || null, year: year.value ? Number(year.value) : null, overview: ov.value.trim() || null, poster: poster.value.trim() || null };
      await save("edits", "PUT", body);
    }), btn("Reset", "", () => save("edits", "PUT", { title: null, year: null, overview: null, poster: null, showKey: null }, "Edits cleared. Rescan or refresh to restore scanned data.")),
      btn("Cancel", "", () => dlg.close())));
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
}

function videoCovers(items) {
  return coverflow(items.map((i) => ({
    art: img(i.poster) || i.art,
    title: [i.title, epLabel(i)].filter(Boolean).join(" · "),
    sub: [i.year, i.rating > 0 && "★ " + Number(i.rating).toFixed(1), fmtDur(i.duration)].filter(Boolean).join(" · "),
    href: i.type === "movie" ? "#/title/" + i.id : undefined,
    play: () => play(i),
  })), { playLabel: "Play selected title" });
}

async function playAlbum(key) {
  try {
    const tracks = await api("/api/music/albums/" + encodeURIComponent(key));
    if (tracks.length) await play(tracks[0], { queue: tracks, index: 0 });
    else toast("No tracks available.");
  } catch (error) { toast(error.message); }
}

const liveSnapshots = new WeakMap();
const views = {
  web(arg, session) {
    const revision = routeRevision;
    return webVideo(arg, session, play, videoTabs("web"), () => session.isCurrent() && revision === routeRevision);
  },
  browser(_arg, session) { return browserPanel(session); },
  device() {
    if (window.NerdflixDeviceLauncher?.open) {
      return h("section", { class: "panel" }, h("h1", null, "On this device"),
        btn("Open device folders", "primary", () => NerdflixDeviceLauncher.open()));
    }
    const root = h("div");
    const close = deviceLibrary(root);
    leave = () => close?.();
    return root;
  },
  libraries(_arg, session, setLeave) { return allLibraries(session, setLeave, views.more); },
  "link-library"(_arg, session, setLeave) { return approveLibrary(session, setLeave); },
  async home(_arg, session) {
    const { api } = session;
    const d = await api("/api/home");
    const s = d.stats;
    const movies = homeItems(d.movies), recent = homeItems(d.recentlyAdded);
    const candidates = [...recent, ...movies];
    const hero = candidates.find(item => String(item.id) === String(d.spotlightId)) ||
      candidates.find(item => item.backdrop) || candidates.find(item => item.poster);
    const root = h("div", null);
    if (!s.items) root.append(await emptyLibrary(session, "Library is empty."));
    const o = display();
    const layout = Array.isArray(d.layout) ? d.layout : await api("/shared/home.json");
    const carousel = o.homeCovers && videoCovers(featured(layout, d));
    if (carousel) root.append(carousel);
    else if (hero) root.append(heroBlock(hero, session));
    if (s.missing) root.append(h("p", { class: "banner" }, `${s.missing} item(s) are offline (share unreachable or files removed).`));
    if (!o.grouped) {
      const seen = new Set(), all = [...recent, ...movies, ...homeItems(d.shows)].filter((i) => !seen.has(i.id) && seen.add(i.id));
      root.append(h("div", { class: "grid" }, all.map((i) => card(i))));
      return root;
    }
    // Continue row: media (movies, episodes, audiobooks/tracks) + in-progress podcasts and books; each has a remove button
    const dismiss = (url) => async (e) => { e.preventDefault(); e.stopPropagation(); try { await session.action(url, { method: "DELETE" }); if (session.isCurrent()) route(); } catch (x) { toast(x.message); } };
    const contRow = [...homeItems(d.continueWatching).map((i) => h("div", { class: "cont" }, continueCard(i, session),
        i.nextUp ? null : h("button", { class: "ib cx", title: "Remove from Continue", "aria-label": "Remove from Continue", onclick: dismiss("/api/history/" + i.id) }, icon("close", 14)))),
      ...homeItems(d.continueExtras).map((x) => h("div", { class: "cont" }, h("a", { class: "card", href: x.href },
        h("div", { class: "poster ph" }, h("div", { class: "bar" }, h("i", { style: { width: Math.round(x.pct * 100) + "%" } }))), h("div", { class: "ct" }, x.title), h("div", { class: "cs" }, x.sub)),
        h("button", { class: "ib cx", title: "Remove from Continue", "aria-label": "Remove from Continue", onclick: dismiss(`/api/continue/${x.type}/${x.id}`) }, icon("close", 14))))];
    const cols = layout.some(({ source }) => source === "collections")
      ? await api("/api/collections", { signal: AbortSignal.timeout(2500) }).catch(() => [])
      : [];
    for (const row of homeRows(layout, d, cols, contRow, o)) {
      const render = row.source === "continueWatching" ? (node) => node : (item) => card(item);
      const continuing = row.source === "continueWatching";
      const section = rail(continuing ? "Continue Watching" : row.title, row.items, { seeAll: row.seeAll, render });
      if (continuing) section.classList.add("continue-rail");
      root.append(section);
    }
    return root;
  },

  async movies(_arg, session) {
    const facets = await session.api("/api/movies/facets");
    const f = JSON.parse(sessionStorage.getItem("hmp_filters") || "{}");
    if (!("language" in f)) f.language = "mine"; // no filtering until the profile has chosen languages
    const grid = h("div", null);
    const covers = h("div");
    const bar = h("div", { class: "filters" });
    const coverActions = h("div", { class: "filters", hidden: true });
    const save = () => { try { sessionStorage.setItem("hmp_filters", JSON.stringify(f)); } catch { /* ignore */ } };
    let request = 0;
    const reload = async () => {
      const generation = ++request;
      save(); drawBar();
      covers.replaceChildren();
      coverActions.hidden = true;
      grid.replaceChildren(skeleton(8));
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(f)) if (v != null && v !== "" && !(Array.isArray(v) && !v.length)) q.set(k, Array.isArray(v) ? v.join(",") : v);
      let r;
      try { r = await session.api("/api/movies?" + q); }
      catch (error) {
        if (generation === request && session.isCurrent()) grid.replaceChildren(empty("Could not load movies.", error.message));
        return;
      }
      if (generation !== request || !session.isCurrent()) return;
      grid.replaceChildren();
      if (!r.groups) {
        const carousel = videoCovers(r.items);
        if (carousel) {
          const toggle = h("button", { class: "btn pill" });
          const update = (on) => {
            carousel.hidden = !on;
            toggle.textContent = on ? "Hide covers" : "Show covers";
            toggle.setAttribute("aria-expanded", String(on));
          };
          toggle.onclick = () => {
            update(carousel.hidden);
            saveDisplay({ ...display(), movieCovers: !carousel.hidden });
          };
          update(display().movieCovers ?? display().homeCovers);
          coverActions.replaceChildren(toggle);
          coverActions.hidden = false;
          covers.append(carousel);
        }
      }
      if (r.groups) for (const g of r.groups) grid.append(h("h2", { class: "sec" }, g.name), h("div", { class: "grid" }, g.items.map((i) => card(i))));
      else if (r.items.length) grid.append(h("div", { class: "grid" }, r.items.map(i => card(i))));
      if (!grid.childElementCount) {
        const hasFilters = Object.entries(f).some(([key, value]) => !["sort", "seed", "group"].includes(key) &&
          (key === "language" ? value !== "mine" && !!value : Array.isArray(value) ? value.length : !!value));
        const message = hasFilters ? "No movies match these filters." : "No movies yet.";
        const state = hasFilters ? empty(message) : await emptyLibrary(session, message);
        if (generation === request && session.isCurrent()) grid.append(state);
      }
    };
    const single = (key, label, options, fmt = (x) => x) => {
      const t = h("button", { class: "btn pill" + (f[key] ? " on" : "") }, f[key] ? `${label}: ${fmt(f[key])}` : label);
      return dropdown(t, [{ label: "Any", value: "", checked: !f[key] }, ...options.map((o) => ({ label: fmt(o), value: String(o), checked: String(f[key]) === String(o) }))], { onpick: (v) => { f[key] = v || undefined; reload(); } });
    };
    function drawBar() {
      const res = h("button", { class: "btn pill" + (f.resolution?.length ? " on" : "") }, f.resolution?.length ? "Resolution: " + f.resolution.join(", ") : "Resolution");
      bar.replaceChildren(
        single("genre", "Genre", facets.genres), single("decade", "Decade", facets.decades, (d) => d + "s"),
        single("minRating", "Min rating", [9, 8, 7, 6, 5], (r) => r + "+"), single("certification", "Rating", facets.certifications),
        single("language", "Language", ["mine", ...facets.languages], code => code === "mine" ? "My languages" : langName(code)),
        dropdown(res, ["2160p", "1080p", "720p"].map((r) => ({ label: r, value: r, checked: f.resolution?.includes(r) })), { multi: true, onpick: (v, on) => { const s = new Set(f.resolution || []); on ? s.add(v) : s.delete(v); f.resolution = [...s]; reload(); } }),
        dropdown(h("button", { class: "btn pill" + (f.watched ? " on" : "") }, f.watched ? (f.watched === "watched" ? "Watched" : "Unwatched") : "Watch status"),
          [{ label: "All", value: "", checked: !f.watched }, { label: "Unwatched", value: "unwatched", checked: f.watched === "unwatched" }, { label: "Watched", value: "watched", checked: f.watched === "watched" }], { onpick: (v) => { f.watched = v || undefined; reload(); } }),
        dropdown(h("button", { class: "btn pill" + (f.group ? " on" : "") }, "Group by" + (f.group ? ": " + f.group : "")),
          [["", "None"], ["genre", "Genre"], ["collection", "Collection"], ["decade", "Decade"], ["rating", "Rating"]].map(([v, l]) => ({ label: l, value: v, checked: (f.group || "") === v })), { onpick: (v) => { f.group = v || undefined; reload(); } }),
        dropdown(h("button", { class: "btn pill" }, "Sort: " + (f.sort || "az")),
          [["az", "A–Z"], ["shuffle", "Shuffle"], ["popular", "Popular"], ["quality", "Quality"], ["newest", "Newest"], ["oldest", "Oldest"]].map(([v, l]) => ({ label: l, value: v, checked: (f.sort || "az") === v })), { onpick: (v) => { f.sort = v; if (v === "shuffle") f.seed = Date.now() % 1e6; reload(); } }),
        studios ? h("button", { class: "btn pill" + (f.studio ? " on" : ""), "aria-expanded": String(!studios.hidden), onclick: () => { studios.hidden = !studios.hidden; drawBar(); } }, f.studio ? "Studio: " + f.studio : "Studios") : "",
        Object.entries(f).some(([k, v]) => (k === "language" ? v !== "mine" : v && (!Array.isArray(v) || v.length))) ? h("button", { class: "btn pill", onclick: () => { for (const k in f) delete f[k]; f.language = "mine"; reload(); } }, "Clear") : "");
    }
    const studios = facets.studios.length ? h("div", { class: "studios", hidden: !f.studio }, facets.studios.slice(0, 30).map((s) =>
      h("button", { class: "studio" + (f.studio === s.name ? " on" : ""), title: s.name, onclick: () => { f.studio = f.studio === s.name ? undefined : s.name; reload(); } }, s.logo ? h("img", { src: img(s.logo, "w92"), alt: s.name, loading: "lazy" }) : s.name))) : null;
    const filters = h("details", { class: "filter-panel", open: !matchMedia("(max-width:700px)").matches }, h("summary", null, "Filters and sort"), bar, studios);
    const root = h("div", null, h("h1", null, "Video"), videoTabs("movies"), catChips("video", f.cat, (v) => { f.cat = v; reload(); }), filters, coverActions, covers, grid);
    reload();
    return root;
  },

  async shows(_arg, session) {
    const cat = sessionStorage.getItem("hmp_cat_shows") || "";
    const shows = await session.api("/api/shows" + (cat ? "?cat=" + cat : ""));
    return h("div", null, h("h1", null, "Video"), videoTabs("shows"), catChips("video", cat, (v) => { try { sessionStorage.setItem("hmp_cat_shows", v || ""); } catch { /* ignore */ } route(); }), shows.length ? h("div", { class: "grid" }, shows.map((s) => card(s))) : await emptyLibrary(session, "No shows yet."));
  },

  // A cast/crew member: TMDB biography plus the movies and shows in this library that list them.
  async person(arg) {
    const [name, id] = arg.split("?");
    const d = await api("/api/people?name=" + encodeURIComponent(name) + (id ? "&id=" + id : ""));
    return h("div", null, h("a", { class: "btn pill", href: "javascript:history.back()" }, "Back"), h("h1", null, d.name),
      [d.born && "Born " + d.born, d.place].filter(Boolean).length ? h("p", { class: "note" }, [d.born && "Born " + d.born, d.place].filter(Boolean).join(" · ")) : null,
      h("p", { class: "overview" }, d.bio || "No biography available."),
      rail("Movies in your library", d.movies),
      rail("Shows in your library", d.shows, { render: (s) => card({ ...s, id: undefined }, { href: "#/show/" + encodeURIComponent(s.key) }) }),
      !d.movies.length && !d.shows.length ? empty("Nothing in your library yet.", "Add a library in Settings → My libraries (admins), or ask whoever runs the server.") : null, tmdbNote());
  },

  // Open personal feeds in YouTube so account credentials stay with the provider.
  async youtube() {
    const q = h("input", { type: "search", placeholder: "Search YouTube", "aria-label": "Search YouTube", value: sessionStorage.getItem("hmp_yt_q") || "" });
    const stage = h("div"), res = h("div", { class: "grid" });
    const play = (v) => { stage.replaceChildren(h("iframe", { class: "yt", allow: "autoplay; encrypted-media; picture-in-picture; fullscreen", allowfullscreen: "", src: `https://www.youtube-nocookie.com/embed/${v.id}?autoplay=1&rel=0` }), h("p", { class: "note" }, v.title)); scrollTo(0, 0); };
    const go = async () => {
      const s = q.value.trim(); if (s.length < 2) return;
      try { sessionStorage.setItem("hmp_yt_q", s); } catch { /* ignore */ }
      res.replaceChildren(h("p", { class: "note" }, "Searching…"));
      try {
        const list = await api("/api/youtube/search?q=" + encodeURIComponent(s));
        res.replaceChildren(...(list.length ? list.map((v) => h("a", { class: "card", href: "#/youtube", onclick: (e) => { e.preventDefault(); play(v); } }, h("div", { class: "poster wide", style: `background-image:url(${v.thumb})` }), h("div", { class: "ct" }, v.title), h("div", { class: "cs" }, v.channel + (v.duration ? " · " + v.duration : "")))) : [h("p", { class: "note" }, "No results.")]));
      } catch (e) { res.replaceChildren(h("p", { class: "note" }, e.message)); }
    };
    q.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    if (q.value) go();
    const feeds = [["Subscriptions", "feed/subscriptions"], ["Home", ""], ["History", "feed/history"]];
    return h("div", null, h("h1", null, "YouTube"),
      h("div", { class: "actions" }, q, btn("Search", "primary", go)),
      h("div", { class: "actions" }, h("span", { class: "note" }, "Open in YouTube"),
        feeds.map(([label, path]) => h("a", { class: "btn pill", href: "https://www.youtube.com/" + path,
          target: window.HmpAndroid ? "_self" : "_blank", rel: "noopener noreferrer" }, label + " ↗"))),
      stage, res);
  },

  more() {
    const links = [["tv", "Live TV"], ["libraries", "My Library"], ["web", "Add-ons"], ["radio", "Radio"], ["podcasts", "Podcasts"], ["movies", "Movies"], ["shows", "Series"], ["upcoming", "Upcoming"], ["music", "Music"], ["watchlist", "Watchlist"],
      ["playlists", "Playlists"], ["books", "Books"], ["photos", "Photos & more"], ["downloads", "Downloads"],
      ["youtube", "YouTube"], ["recordings", "Recordings"], ["history", "History"], ["requests", "Requests"], ["device", "On this device"],
      ["browser", "Browser"], ["settings", "Settings"], ["settings/servers", "Servers & devices"]];
    return h("section", { class: "library-shortcuts" }, h("h2", null, "More"),
      h("div", { class: "morelist" }, links.filter(([id]) => !["browser", "requests"].includes(id) || canBrowse()).map(([route, label]) => h("a", { href: "#/" + route }, label))));
  },

  upcoming(_arg, session) { return upcoming(session, play); },
  together(code, session) { return joinTogether(code, session, player); },

  async show(key) {
    const [d, me] = await Promise.all([api("/api/shows/" + encodeURIComponent(key)), api("/api/me")]);
    const m = d.meta;
    const all = d.seasons.flatMap((s) => s.episodes);
    const target = all.find((e) => e.id === d.target?.id);
    const resumeEp = target || all.find((e) => e.progress?.resumable && !e.progress.watched) || all.find((e) => !e.progress?.watched) || all[0];
    return h("div", { class: "detail" }, backdrop(d), h("div", { class: "dhead" },
      h("div", { class: "dposter", style: { backgroundImage: d.poster ? `url(${img(d.poster, "w342")})` : "", viewTransitionName: d.poster ? "hero" : "" } }),
      h("div", { class: "dinfo" }, h("h1", null, d.title), chips(rating(m?.rating), m?.certification, ...(d.genres || [])), m?.tagline ? h("p", { class: "tag" }, m.tagline) : null,
        h("p", { class: "ov" }, d.overview || ""),
        h("div", { class: "actions" }, btn((target ? ({ resume: "Resume ", next: "Play next ", replay: "Play again " }[d.target.action] || "Play ") : resumeEp.progress?.resumable ? "Resume " : "Play ") + epLabel(resumeEp), "primary", () => play(resumeEp, { queue: all, index: all.indexOf(resumeEp) }), "play"), voteButtons(all[0].id, d.vote)))),
      d.seasons.map((s) => h("section", null, secHead(`Season ${s.season}`), h("div", { class: "eps" }, s.episodes.map((e) => episodeRow(e, all))))),
      canManage(me) ? matchPanel(all[0].id, true, d.title) : null, castCrew(m), tmdbNote());
  },

  async title(id, session) {
    const [d, me] = await Promise.all([session.api("/api/media/" + id), session.api("/api/me")]);
    const m = d.meta;
    const episode = d.type === "episode";
    const [primary, ...secondary] = playButtons(d, undefined, session).children;
    const actions = [...secondary,
      !episode && playlistBtn([d.id], "/api/playlists", "Add to playlist", "Playlist", session),
      !episode && canManage(me) && playlistBtn([d.id], "/api/collections", "Add to collection", "Collection", session),
      !episode && canManage(me) && btn("Edit details", "", () => editDialog(d, session).catch((e) => toast(e.message))),
      canManage(me) && btn("Add subtitles", "", () => subtitleDialog(d, session)),
      !episode && downloadBtn(d),
      me.kind === "admin" && deleteBtn(d, () => { location.hash = "#/movies"; }, session),
      !episode && btn(d.progress?.watched ? "Mark unwatched" : "Mark watched", "", async () => {
        try {
          await session.action(`/api/media/${d.id}/watched`, { method: "POST", body: { watched: !d.progress?.watched } });
          if (session.isCurrent()) { window.dispatchEvent(new Event("nerdflix:progress-saved")); route(); }
        } catch (error) { toast(error.message); }
      })].filter(Boolean);
    const back = h("a", { class: "btn title-back", href: lastBrowseRoute, "aria-label": "Back" }, icon("back", 22));
    const recs = rail("More like this", d.similar);
    recs?.classList.add("title-recommendations");
    return h("div", { class: "detail video-detail" }, backdrop(d, true), back,
      actions.length ? titleMenu(actions) : null, h("div", { class: "dhead" },
      h("div", { class: "dposter", style: { backgroundImage: d.poster ? `url(${img(d.poster, "w342")})` : "", viewTransitionName: d.poster ? "hero" : "" } }),
      h("div", { class: "dinfo" }, h("h1", null, episode ? `${d.title} · ${epLabel(d)}` : d.title), titleFacts(d),
        d.tagline ? h("p", { class: "tag" }, d.tagline) : null,
        d.overview ? h("p", { class: "ov" }, d.overview) : null,
        h("div", { class: "actions title-actions" }, primary, watchlistBtn(d, session), voteButtons(d.id, d.vote, session)),
        m?.cast?.length ? h("p", { class: "title-cast" }, m.cast.slice(0, 3).map(person => person.name).join(", ")) : null)),
      d.versions?.length ? h("div", { class: "versions" }, h("span", { class: "note" }, "Versions"), d.versions.map((v) => h("a", { class: "btn pill" + (v.id === d.id ? " on" : ""), href: "#/title/" + v.id }, [v.resolution, v.size ? fmtBytes(v.size) : null].filter(Boolean).join(" · ") || "File " + v.id))) : null,
      recs, castCrew(m), studioRow(m), episode ? null : detailsTable(d), !episode && canManage(me) ? matchPanel(d.id, false, d.title, d.year) : null, tmdbNote());
  },

  // Full-screen profile picker (admin only: other profiles cannot see the list). Same PIN rule as the menu.
  async profiles() {
    const me = await api("/api/me");
    const list = me.kind === "admin" ? await api("/api/profiles").catch(() => []) : [];
    if (list.length < 2) { location.hash = "#/"; return h("div"); }
    const cur = getProfile() ?? "1";
    return h("div", { class: "who" }, h("h1", null, "Who's watching?"),
      h("div", { class: "who-row" }, list.map((p) => h("button", { class: "who-p" + (String(p.id) === cur ? " on" : ""), type: "button", onclick: async () => { location.hash = "#/"; await chooseProfile(p); } },
        avatarEl(p), h("strong", null, p.name), p.id === 1 ? h("span", { class: "tagb" }, "ADMIN") : p.kids ? h("span", { class: "tagb kids" }, "KIDS") : null))),
      h("a", { class: "btn pill", href: "#/settings" }, "Manage profiles"),
      h("p", { class: "note" }, "Only the admin can add profiles. A new profile sees nothing until the admin shares libraries with it."));
  },

  async music() {
    const cat = sessionStorage.getItem("hmp_cat_music") || "";
    const albums = await api("/api/music/albums" + (cat ? "?cat=" + cat : ""));
    return h("div", null, h("h1", null, "Music"), musicTabs("music"), catChips("audio", cat, (v) => { try { sessionStorage.setItem("hmp_cat_music", v || ""); } catch { /* ignore */ } route(); }), coverflow(albums.map((a) => ({ art: a.art, title: a.album, sub: a.artist, href: "#/album/" + encodeURIComponent(a.key), play: () => playAlbum(a.key) })), { square: true, playLabel: "Play selected album" }), albums.length ? h("div", { class: "grid" }, albums.map((a) =>
      h("a", { class: "card", href: "#/album/" + encodeURIComponent(a.key) }, h("div", { class: "poster sq" }, h("span", { class: "ph" }, icon("music", 40)), artImg(a.art)), h("div", { class: "ct" }, a.album), h("div", { class: "cs" }, `${a.artist} · ${a.tracks} track${a.tracks === 1 ? "" : "s"}`)))) : empty("No music yet.", "Albums appear here once a music library is added and scanned.", "music"));
  },

  async album(key) {
    const [tracks, me] = await Promise.all([api("/api/music/albums/" + encodeURIComponent(key)), api("/api/me")]);
    return h("div", { class: "detail" }, h("div", { class: "dhead" }, tracks[0] ? h("div", { class: "dposter sq poster" }, h("span", { class: "ph" }, icon("music", 40)), artImg(tracks[0].art)) : null, h("div", { class: "dinfo" }, h("h1", null, tracks[0]?.album || "Album"), h("p", { class: "ov" }, tracks[0]?.artist || ""),
      btn("Play album", "primary", () => play(tracks[0], { queue: tracks, index: 0 }), "play"), playlistBtn(tracks.map((t) => t.id)))),
      h("div", { class: "eps" }, tracks.map((t, i) => {
        const row = h("button", { class: "ep", "data-tid": t.id, onclick: () => play(t, { queue: tracks, index: i, fresh: true }) },
          h("span", { class: "en" }, t.track ?? i + 1), h("span", { class: "et" }, t.title), h("span", { class: "ed" }, fmtDur(t.duration)));
        if (me.kind !== "admin") return row;
        const wrap = h("div", { style: { display: "flex", gap: "6px", alignItems: "stretch" } }, row, h("button", { class: "ib", title: "Delete this song from disk", "aria-label": "Delete " + t.title, style: { flex: "none" }, onclick: async () => {
          if (!confirm(`Delete “${t.title}”? You can restore the file for 30 days from Settings → My libraries → Trash.`)) return;
          try { await api("/api/media/" + t.id, { method: "DELETE" }); toast("Deleted"); wrap.remove(); } catch (e) { toast(e.message); }
        } }, "✕"));
        row.style.flex = "1";
        return wrap;
      })));
  },

  // One guide for library channels and live sources. Rows are normalised to {key, label, name, slots, tune}.
  async tv(_arg, session) {
    const { api } = session;
    const revision = routeRevision;
    const hours = 3, win = hours * 3_600_000, half = 1_800_000;
    let at = Math.floor(Date.now() / half) * half;
    const me = await api("/api/me"), isAdmin = canManage(me);
    const canRecord = me.canRecord ?? isAdmin;
    const { favourites: favs, save: saveFavs, importLegacy } = await guideFavourites(session, me);
    const guideAt = () => api(`/api/tv/guide?at=${at}&hours=${hours}`).catch(() => []);
    let lib = await guideAt();
    let group = "", q = "", country = "", language = "mine", onlyFavs = false, onlyGuide = false, rows = [], groups = [], channels = [];
    let countries = [], languages = [], recent = [], showUnavailable = false;
    const recentRail = h("div", { class: "actions" });
    const liveQuery = () => { const p = new URLSearchParams({ at, hours, limit: 200, offset: channels.length, radio: "no", guide: onlyGuide ? "only" : "first" }); if (group) p.set("group", group); if (q) p.set("q", q); if (country) p.set("country", country); if (language) p.set("lang", language); if (showUnavailable) p.set("unavailable", "1"); if (onlyFavs) p.set("ids", [...favs].filter((k) => k[0] === "l").map((k) => k.slice(1)).join(",") || "0"); return p; };
    const pct = (t) => Math.max(0, Math.min(100, ((t - at) / win) * 100));
    const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const onNow = (b) => b.start <= Date.now() && Date.now() < b.end;
    // Runs of programmes too short to read (under ~7% of the window) become one block, so a channel of short clips stays legible.
    const blocks = (slots) => {
      const out = [];
      for (const sl of slots) {
        const b = { start: sl.start, end: sl.end, n: 1, title: sl.item.title + (sl.item.season != null ? " " + epLabel(sl.item) : ""), text: sl.item.overview, image: (sl.item.backdrop || sl.item.poster) && img(sl.item.backdrop || sl.item.poster, "w780") }, last = out[out.length - 1];
        if (last && (last.end - last.start) / win < 0.07 && (b.end - b.start) / win < 0.07 && b.start - last.end < 1000) { last.end = b.end; last.n++; } else out.push(b);
      }
      return out;
    };
    const current = () => revision === routeRevision && session.isCurrent();
    if (!current()) return h("div");
    const grid = h("div", { class: "tvgrid" }), note = h("span", { class: "note", role: "status" }), prev = guidePreview(session);
    const retry = btn("Retry guide", "", () => grid.hidden ? route() : load());
    retry.hidden = true;
    const noMatches = empty("No channels match these filters.", null, "tv");
    // The preview video follows the channel you rest on after a short pause (so a quick sweep does not churn tuners); the first favourite, else the first live channel, starts by itself.
    let dwell = 0, onair = null, timer = 0, generation = 0;
    leave = () => { clearTimeout(dwell); clearTimeout(timer); prev.stop(); };
    const follow = (r) => { clearTimeout(dwell); if (r.live && r.available !== false && r.key !== onair) dwell = setTimeout(() => { if (current()) { onair = r.key; prev.live({ id: r.id, name: r.name }); } }, 300); };
    const stopThen = (f) => () => { if (current()) { prev.stop(); onair = null; f(); } };
    const show = (r, b) => b ? prev.show({ title: b.title + (b.n > 1 ? ` (+${b.n - 1} more)` : ""), meta: `${r.label} ${r.name} · ${clock(b.start)}–${clock(b.end)}${onNow(b) ? " · on now" : ""}`, text: b.text, image: b.image, watch: r.tune, record: canRecord && r.live && b.n === 1 && b.end > Date.now() ? (series, o) => session.action("/api/recordings", { method: "POST", body: { channelId: r.id, title: b.title, start: b.start, stop: b.end, series, ...o } }).then(() => toast(series ? "Every airing will be recorded" : "Scheduled"), (e) => toast(e.message)) : null }) : prev.show({ title: r.name, meta: `${r.label} ${r.name} · no guide data`, watch: r.tune });
    const draw = () => {
      const phone = matchMedia("(max-width:700px)").matches; // phones list what is on now and next per channel instead of a wide timeline
      const head = h("div", { class: "tvrow tvhead" }, h("div", { class: "tvch" }), h("div", { class: "tvtrack" }, [...Array(hours * 2)].map((_, i) => h("span", { class: "tvtick", style: { left: (i / (hours * 2)) * 100 + "%" } }, clock(at + i * 1_800_000)))));
      const body = rows.map((r) => h("div", { class: "tvrow" },
        h("div", { class: "tvch" },
          h("button", { class: "star" + (favs.has(r.key) ? " on" : ""), title: "Favourite", "aria-label": "Favourite " + r.name, onclick: () => {
            if (!current()) return;
            favs.has(r.key) ? favs.delete(r.key) : favs.add(r.key);
            saveFavs().catch((e) => toast(e.message));
            onlyFavs ? load() : draw();
          } }, "★"),
          h("span", { class: "tvn" }, r.label), h("button", { class: "tvname linkish", onclick: r.tune }, r.name + (r.available === false ? " · Unavailable" : "")),
          isAdmin && r.live ? h("button", { class: "star hide", title: "Hide this channel", "aria-label": "Hide " + r.name, onclick: async () => { try { await session.action("/api/live/channels/" + r.id, { method: "PUT", body: { hidden: true } }); load(); } catch (e) { toast(e.message); } } }, "✕") : null),
        h("div", { class: "tvtrack" }, r.slots.length ? r.slots.map((b) => {
          const l = pct(b.start), w = pct(b.end) - l;
          return w < 0.3 ? null : h("button", { class: "tvslot" + (onNow(b) ? " live" : "") + (b.n > 1 ? " mix" : ""), style: { left: l + "%", width: w + "%" }, title: `${b.title}${b.n > 1 ? ` and ${b.n - 1} more` : ""} · ${clock(b.start)}–${clock(b.end)}${b.text && b.n === 1 ? "\n" + b.text : ""}`, onclick: r.tune, onmouseenter: () => { show(r, b); follow(r); }, onfocus: () => { show(r, b); follow(r); } },
            w > 7 || phone ? [h("strong", null, b.title), h("small", null, b.n > 1 ? `+${b.n - 1} more` : phone ? `${clock(b.start)}–${clock(b.end)}` : clock(b.start)), phone && onNow(b) ? h("i", { class: "tvprog", style: { width: Math.max(2, Math.min(100, ((Date.now() - b.start) / (b.end - b.start)) * 100)) + "%" } }) : null] : null);
        }) : h("button", { class: "tvnone", onclick: r.tune }, "No guide data. Watch live"), Date.now() >= at && Date.now() < at + win ? h("i", { class: "tvnow", style: { left: pct(Date.now()) + "%" } }) : null)));
      grid.hidden = !rows.length;
      prev.el.hidden = !rows.length;
      noMatches.hidden = !!rows.length;
      grid.replaceChildren(head, ...body);
      const live = rows.filter(r => r.live && r.available !== false);
      const first = live.find(r => favs.has(r.key)) || live[0];
      const pick = first || rows[0];
      if (pick) show(pick, pick.slots.find(onNow));
      const epoch = generation;
      void browserBatch({ version: 1, generation: epoch, op: "live_selection", visible: live.map(r => r.key),
        favourites: [...favs], recent: recent.map(id => "l" + id), current: onair }).catch(() => null).then(batch => {
        if (!current() || generation !== epoch) return;
        const result = batch?.generation === epoch ? batch.result : null;
        const preview = live.find(r => r.key === result?.selected) || first;
        if (preview && !onair && !player.item && !note.dataset.offline && !matchMedia("(max-width:700px)").matches) {
          onair = preview.key; prev.live({ id: preview.id, name: preview.name });
        }
        const list = (result?.recent || []).map(key => live.find(r => r.key === key)).filter(Boolean);
        recentRail.replaceChildren(...(list.length ? [h("strong", null, "Recent"), ...list.map(r => btn(r.name, "", r.tune))] : []));
      });
    };
    const moreBtn = btn("Show more", "pill", () => load(true));
    moreBtn.hidden = true;
    const load = async (append = false) => {
      if (!current()) return;
      if (!append) channels = [];
      const request = ++generation;
      let g = { channels: [], total: 0, groups }, err = "", mayRetry = false;
      if (group !== "__lib") try {
        g = await session.api("/api/live/guide?" + liveQuery());
      } catch (e) {
        err = e.message;
        mayRetry = !e.status || e.status >= 500;
        const cached = liveSnapshots.get(session);
        if (cached && !e.status) {
          g = { ...cached, channels: cached.channels.filter(channel => channel.publicUrl) };
        }
      }
      if (!current() || request !== generation) return;
      if (err && append) {
        note.textContent = "Could not load more channels. Try again.";
        return;
      }
      retry.hidden = !mayRetry;
      note.dataset.offline = err && g.channels.length ? "true" : "";
      channels = append && !err ? channels.concat(g.channels) : g.channels;
      if (!err && group !== "__lib") liveSnapshots.set(session, { ...g, channels });
      moreBtn.hidden = !!err || channels.length >= g.total;
      if (g.groups.length) groups = g.groups;
      countries = g.countries || countries; languages = g.langs || languages; recent = g.recent || recent;
      const mine = (!group || group === "__lib") ? lib.filter((r) => (!q || r.name.toLowerCase().includes(q.toLowerCase())) && (!onlyFavs || favs.has("t" + r.id))) : [];
      rows = [
        ...channels.map((c) => ({ key: "l" + c.id, id: c.id, live: true, label: c.label, name: c.name, available: c.available !== 0, slots: c.slots.map((s) => ({ start: s.start, end: s.stop, n: 1, title: s.title, text: s.desc })), tune: stopThen(() => player.tuneLive(c, channels, session)) })),
        ...mine.map((r) => ({ key: "t" + r.id, label: String(r.number), name: r.name, slots: blocks(r.slots), tune: stopThen(() => player.tune(r.id, mine.map((x) => x.id), session)) })),
      ];
      note.textContent = note.dataset.offline ? "Server offline. Showing available public streams." : err && !err.includes("not allowed") ? err : g.total > channels.length ? `Showing ${channels.length} of ${g.total} live channels.` : `${rows.length} channel${rows.length === 1 ? "" : "s"}`;
      draw();
    };
    await load();
    const heading = h("div", { class: "tv-heading" }, h("h1", null, "TV"),
      canRecord ? h("a", { class: "btn", href: "#/recordings" }, "Recordings") : null);
    if (!rows.length && !groups.length && !lib.length) {
      const state = empty(retry.hidden ? "No channels are available." : "The guide is unavailable.", null, "tv");
      if (retry.hidden && isAdmin && me.profileKids === false && me.locked === false) {
        const host = await session.api("/api/host").catch(() => null);
        if (!host?.capabilities || host.capabilities.dvr) state.append(h("div", { class: "empty-action" },
          h("a", { class: "btn primary", href: "#/settings/live-tv" }, "Set up Live TV")));
      }
      return h("div", null, heading, retry, state);
    }
    const importButton = importLegacy ? btn("Import old favourites", "", async () => {
      try { await importLegacy(); if (current()) { importButton.remove(); load(); } } catch (e) { toast(e.message); }
    }) : null;
    const search = h("input", { type: "search", placeholder: "Search channels", "aria-label": "Search channels", oninput: (e) => { clearTimeout(timer); timer = setTimeout(() => { q = e.target.value.trim(); load(); }, 250); } });
    const sel = h("select", { "aria-label": "Group", onchange: (e) => { group = e.target.value; load(); } }, h("option", { value: "" }, "All channels"), lib.length ? h("option", { value: "__lib" }, "My channels") : null, groups.map((g) => h("option", { value: g }, g)));
    // Jump to a later window (the guide data runs a few hours to days ahead, depending on the source).
    const jump = h("select", { "aria-label": "Jump to time", onchange: async (e) => { at = Math.floor((Date.now() + Number(e.target.value) * 3_600_000) / half) * half; lib = await guideAt(); load(); } },
      [["Now", 0], ["In 3 hours", 3], ["In 6 hours", 6], ["In 12 hours", 12], ["Tomorrow", 24]].map(([t, v]) => h("option", { value: v }, t)));
    const picker = (label, values, changed) => h("select", { "aria-label": label, onchange: e => { changed(e.target.value); load(); } },
      h("option", { value: "" }, label), ...values.map(([value, name]) => h("option", { value }, name)));
    return h("div", null, heading,
      h("div", { class: "tv-query actions" }, search, groups.length || lib.length ? sel : null, jump),
      h("details", { class: "filter-panel" }, h("summary", null, "Channel filters"),
        h("div", { class: "tv-options" },
          countries.length ? picker("Country", countries.map(c => [c, c]), c => country = c) : null,
          languages.length ? h("select", { "aria-label": "Language", onchange: e => { language = e.target.value; load(); } }, h("option", { value: "mine" }, "My languages"), h("option", { value: "" }, "All languages"), languages.map(l => h("option", { value: l }, l))) : null,
          h("label", null, h("input", { type: "checkbox", onchange: e => { onlyGuide = e.target.checked; load(); } }), "Has guide"),
          h("label", null, h("input", { type: "checkbox", onchange: e => { onlyFavs = e.target.checked; load(); } }), "Favourites only"),
          h("label", null, h("input", { type: "checkbox", onchange: e => { showUnavailable = e.target.checked; load(); } }), "Include unavailable channels"), importButton)),
      h("div", { class: "actions" }, note, retry), prev.el, recentRail,
      grid, noMatches, h("div", { class: "actions" }, moreBtn));
  },
  live(arg, session) { return views.tv(arg, session); },

  // Podcasts: subscribe by RSS URL; episodes stream through the server; position is saved per profile. No cover art: feed images live on third-party hosts the page should not contact.
  async podcasts() {
    const list = await api("/api/podcasts");
    const url = h("input", { type: "url", placeholder: "https://example.com/feed.xml", "aria-label": "Podcast feed URL" });
    const add = btn("Subscribe", "", async () => {
      try { const r = await api("/api/podcasts", { method: "POST", body: { url: url.value.trim() } }); location.hash = "#/podcast/" + r.id; } catch (e) { toast(e.message); }
    });
    // LibriVox: public-domain audiobooks. Search, then add a book; it becomes a podcast whose episodes are the chapters.
    const q = h("input", { type: "search", placeholder: "Search LibriVox audiobooks (public domain)", "aria-label": "Search LibriVox" });
    const found = h("div", { class: "list" });
    const search = btn("Search", "", async () => {
      try {
        const r = await api("/api/librivox?q=" + encodeURIComponent(q.value.trim()));
        found.replaceChildren(...(r.length ? r : [h("p", { class: "note" }, "No matches. Search matches the start of the title.")]).map((b) => b.rss ? h("div", { class: "row" }, h("span", null, `${b.title}${b.author ? " by " + b.author : ""} (${b.time})`),
          btn("Add", "", async () => { try { const x = await api("/api/podcasts", { method: "POST", body: { url: b.rss } }); location.hash = "#/podcast/" + x.id; } catch (e) { toast(e.message); } })) : b));
      } catch (e) { toast(e.message); }
    });
    q.addEventListener("keydown", (e) => { if (e.key === "Enter") search.click(); });
    return h("div", null, h("h1", null, "Music"), musicTabs("podcasts"),
      h("div", { class: "row" }, url, add), h("div", { class: "row" }, q, search), found,
      list.length ? h("div", { class: "grid" }, list.map((p) => h("a", { class: "card", href: "#/podcast/" + p.id }, h("div", { class: "poster" }, h("span", { class: "ph" }, p.title)), h("div", { class: "ct" }, p.title)))) : empty("No podcasts yet. Paste a feed URL above."));
  },

  async podcast(id) {
    const revision = routeRevision, profile = getProfile(), token = getToken();
    const path = "/api/podcasts/" + id;
    const p = await api(path);
    const audio = h("audio", { controls: true, preload: "none", style: { width: "100%" } });
    const now = h("div", { class: "cs" }, "Pick an episode");
    let selected = null;
    let links = new Map(p.episodes.map((episode) => [episode.id, episode.src]));
    const owns = () => profile === getProfile() && token === getToken();
    const isCurrent = (episode) => episode && selected === episode && revision === routeRevision && owns();
    const save = () => {
      if (!owns() || !selected?.loaded || audio.currentSrc !== selected.url || audio.currentTime <= 1) return;
      const duration = Number.isFinite(audio.duration) ? audio.duration : selected.episode.duration || 0;
      api(`/api/podcasts/episodes/${selected.episode.id}/progress`, { method: "PUT", body: { pos: audio.currentTime, duration }, keepalive: true }).catch(() => {});
    };
    const speed = h("select", { "aria-label": "Speed", onchange: () => { audio.playbackRate = Number(speed.value); } }, [0.75, 1, 1.25, 1.5, 2].map((v) => h("option", { value: v, selected: v === 1 }, v + "×")));
    const open = (entry, src, position) => {
      entry.url = new URL(src, location.href).href;
      entry.position = position;
      entry.loaded = false;
      audio.src = entry.url; // signed URL: <audio> cannot send the token header
      audio.playbackRate = Number(speed.value);
      if (entry.wantsPlay) audio.play().catch(() => {});
    };
    audio.addEventListener("loadedmetadata", () => {
      const entry = selected;
      if (!isCurrent(entry) || audio.currentSrc !== entry.url) return;
      if (entry.position > 0) audio.currentTime = entry.position;
      entry.loaded = true;
    });
    audio.addEventListener("timeupdate", () => {
      const entry = selected;
      if (!isCurrent(entry) || !entry.loaded || audio.currentSrc !== entry.url) return;
      entry.position = audio.currentTime;
      if (Date.now() - entry.savedAt > 15000) { entry.savedAt = Date.now(); save(); }
    });
    audio.addEventListener("play", () => { if (isCurrent(selected)) selected.wantsPlay = true; });
    audio.addEventListener("pause", () => {
      if (!isCurrent(selected) || !selected.loaded || audio.currentSrc !== selected.url) return;
      if (!audio.error) selected.wantsPlay = false;
      save();
    });
    audio.addEventListener("error", async () => {
      const entry = selected;
      if (!isCurrent(entry) || audio.src !== entry.url || !audio.error || entry.renewal) return;
      if (!entry.renewed) {
        entry.renewed = true;
        const position = entry.loaded ? audio.currentTime || entry.position : entry.position;
        entry.renewal = new AbortController();
        try {
          const samePodcast = await api(path, { signal: entry.renewal.signal });
          if (!isCurrent(entry)) return;
          links = new Map(samePodcast.episodes.map((episode) => [episode.id, episode.src]));
          const src = links.get(entry.episode.id);
          if (src) { open(entry, src, position); return; }
        } catch { /* Leaving or switching episodes cancels the renewal. */ }
        finally { entry.renewal = null; }
      }
      if (isCurrent(entry)) toast("Could not play this episode");
    });
    if (revision === routeRevision) leave = () => {
      save();
      selected?.renewal?.abort();
      selected = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    };
    const play = (episode) => {
      if (revision !== routeRevision || !owns()) return;
      const src = links.get(episode.id);
      if (!src) { toast("This episode is no longer available"); return; }
      save();
      selected?.renewal?.abort();
      selected = { episode, wantsPlay: true, savedAt: 0 };
      now.textContent = episode.title;
      const resume = episode.pos > 5 && (!episode.pdur || episode.pos < episode.pdur - 30) ? episode.pos : 0;
      open(selected, src, resume);
    };
    return h("div", null, h("a", { class: "btn pill", href: "#/podcasts" }, "Podcasts"), h("h1", null, p.title),
      h("div", { class: "row" },
        btn("Refresh", "", async () => { try { await api(`/api/podcasts/${id}/refresh`, { method: "POST" }); route(); } catch (e) { toast(e.message); } }),
        btn("Unsubscribe", "", async () => { if (confirm("Unsubscribe from " + p.title + "?")) { await api("/api/podcasts/" + id, { method: "DELETE" }); location.hash = "#/podcasts"; } })),
      now, audio, h("label", null, "Speed ", speed),
      h("div", { class: "list" }, p.episodes.map((e) => h("button", { class: "mi", onclick: () => play(e) },
        h("span", null, e.title), h("span", { class: "grow" }), h("small", null, [e.pub ? new Date(e.pub).toLocaleDateString() : "", e.duration ? fmtDur(e.duration) : "", e.pos > 5 && e.pdur && e.pos > e.pdur - 30 ? "played" : e.pos > 5 ? "resume " + fmtDur(e.pos) : ""].filter(Boolean).join(" · "))))));
  },

  async playlists() {
    const lists = await api("/api/playlists");
    const make = btn("New playlist", "", async () => {
      const name = prompt("Playlist name");
      if (!name?.trim()) return;
      try { const r = await api("/api/playlists", { method: "POST", body: { name } }); location.hash = "#/playlist/" + r.id; } catch (e) { toast(e.message); }
    });
    return h("div", null, h("h1", null, "Playlists"), h("div", { class: "row" }, make),
      lists.length ? h("div", { class: "grid" }, lists.map((p) => h("a", { class: "card", href: "#/playlist/" + p.id }, h("div", { class: "poster sq" }, h("span", { class: "ph" }, icon("music", 40))), h("div", { class: "ct" }, p.name), h("div", { class: "cs" }, `${p.count} item${p.count === 1 ? "" : "s"}`)))) : empty("No playlists yet. Use \"Add to playlist\" on an album or title."));
  },

  async playlist(id) {
    const p = await api("/api/playlists/" + id);
    const send = async (path, method, body) => { try { await api(`/api/playlists/${id}${path}`, { method, body }); route(); } catch (e) { toast(e.message); } };
    const move = (i, d) => { const ids = p.items.map((t) => t.id); [ids[i], ids[i + d]] = [ids[i + d], ids[i]]; return send("/order", "PUT", { ids }); };
    return h("div", null, h("a", { class: "btn pill", href: "#/playlists" }, "Playlists"), h("h1", null, p.name),
      h("div", { class: "row" },
        p.items.length ? btn("Play", "primary", () => play(p.items[0], { queue: p.items, index: 0, fresh: true }), "play") : null,
        btn("Rename", "", () => { const n = prompt("Playlist name", p.name); if (n?.trim()) send("", "PUT", { name: n }); }),
        btn("Delete", "", async () => { if (confirm("Delete " + p.name + "?")) { await api("/api/playlists/" + id, { method: "DELETE" }); location.hash = "#/playlists"; } })),
      p.items.length ? h("div", { class: "eps" }, p.items.map((t, i) => h("div", { class: "ep" },
        h("button", { class: "mi", onclick: () => play(t, { queue: p.items, index: i, fresh: true }) }, h("span", { class: "en" }, i + 1), h("span", { class: "et" }, t.title), h("span", { class: "ed" }, fmtDur(t.duration))),
        h("button", { class: "ib", title: "Move up", disabled: i === 0, onclick: () => move(i, -1) }, "↑"),
        h("button", { class: "ib", title: "Move down", disabled: i === p.items.length - 1, onclick: () => move(i, 1) }, "↓"),
        h("button", { class: "ib", title: "Remove", onclick: () => send("/items/" + t.id, "DELETE") }, "✕")))) : empty("Empty. Add items from an album or a title."));
  },

  async collection(id) {
    const [c, me] = await Promise.all([api("/api/collections/" + id), api("/api/me")]);
    const admin = canManage(me);
    const act = async (path, method, body) => { try { await api(`/api/collections/${id}${path}`, { method, body }); route(); } catch (e) { toast(e.message); } };
    return h("div", null, h("a", { class: "btn pill", href: "#/" }, "Home"), h("h1", null, c.name),
      admin ? h("div", { class: "row" },
        btn("Rename", "", () => { const n = prompt("Collection name", c.name); if (n?.trim()) act("", "PUT", { name: n }); }),
        btn("Delete", "", async () => { if (confirm("Delete " + c.name + "? The titles stay in the library.")) { await api("/api/collections/" + id, { method: "DELETE" }); location.hash = "#/"; } })) : null,
      c.items.length ? h("div", { class: "grid" }, c.items.map((i) => h("div", null, card(i), admin ? btn("Remove", "", () => act("/items/" + i.id, "DELETE")) : null))) : empty("Empty. Open a title and use \"Add to collection\"."));
  },

  // Photos: albums are folders; an album opens as a date-ordered grid, and any photo opens a viewer with arrow keys and a slideshow.
  async photos(album) {
    const revision = routeRevision;
    const cat = sessionStorage.getItem("hmp_cat_photos") || "", q = cat ? "cat=" + cat : "";
    const chips = catChips("photos", cat, (v) => { try { sessionStorage.setItem("hmp_cat_photos", v || ""); } catch { /* ignore */ } route(); });
    const day = (t) => new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
    if (!album) {
      const albums = await api("/api/photos/albums" + (q ? "?" + q : ""));
      return h("div", null, h("h1", null, "Photos, comics and games"), libraryTabs("photos"), chips, albums.length ? h("div", { class: "grid" }, albums.map((a) =>
        h("a", { class: "card", href: "#/photos/" + encodeURIComponent(a.album) }, h("div", { class: "poster sq", style: { backgroundImage: `url(${a.cover})` } }),
          h("div", { class: "ct" }, a.album), h("div", { class: "cs" }, `${a.count} photo${a.count === 1 ? "" : "s"} · ${day(a.last)}`)))) : empty("No photos yet. Add a library with the Photos category in Settings, then scan."));
    }
    const path = "/api/photos?album=" + encodeURIComponent(album) + (q ? "&" + q : "");
    const list = await api(path);
    let links = new Map(list.map((photo) => [photo.id, photo.full])), renewal;
    const renew = async (id, failedUrl) => {
      if (links.get(id) !== failedUrl) return links.get(id);
      renewal ??= api(path).then((photos) => {
        links = new Map(photos.map((photo) => [photo.id, photo.full]));
        return links;
      }).finally(() => { renewal = null; });
      return (await renewal).get(id);
    };
    const open = (start) => {
      if (routeRevision !== revision) return;
      let i = start, timer = null;
      const img = h("img", { alt: "" }), cap = h("div", { class: "pcap" }), play = btn("Slideshow", "", () => toggle());
      const where = (p) => p.lat != null ? ` · ${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}` : "";
      const show = (n) => {
        i = (n + list.length) % list.length;
        const p = list[i], url = links.get(p.id);
        if (url) showSignedImage(img, url, () => renew(p.id, url));
        else { img.onerror = null; img.removeAttribute("src"); }
        cap.textContent = `${p.title} · ${day(p.taken)}${where(p)} · ${i + 1}/${list.length}`;
      };
      const toggle = () => { if (timer) { clearInterval(timer); timer = null; play.textContent = "Slideshow"; } else { timer = setInterval(() => show(i + 1), 4000); play.textContent = "Pause"; } };
      const close = () => {
        clearInterval(timer);
        img.onerror = null;
        document.removeEventListener("keydown", key);
        ov.remove();
        if (leave === close) leave = null;
      };
      const key = (e) => { if (e.key === "Escape") close(); else if (e.key === "ArrowRight") show(i + 1); else if (e.key === "ArrowLeft") show(i - 1); else if (e.key === " ") { e.preventDefault(); toggle(); } };
      const ov = h("div", { class: "lightbox", role: "dialog", "aria-label": "Photo viewer" }, img, cap,
        h("div", { class: "pbar" }, btn("Previous", "", () => show(i - 1)), play, btn("Next", "", () => show(i + 1)), btn("Close", "", close)));
      leave = close;
      document.addEventListener("keydown", key); document.body.append(ov); show(i);
    };
    return h("div", null, h("a", { class: "btn pill", href: "#/photos" }, "Albums"), h("h1", null, album),
      h("p", { class: "note" }, `${list.length} photos`),
      h("div", { class: "grid pgrid" }, list.map((p, n) => h("a", { class: "card", href: "#", title: p.title + " · " + day(p.taken), onclick: (e) => { e.preventDefault(); open(n); } }, h("div", { class: "poster sq", style: { backgroundImage: `url(${p.thumb})` } })))));
  },

  // Live radio: stations (M3U channels in a "Radio..." group) as a list with logo, what is on per the guide, and the song title (ICY) for the station playing.
  async radio() {
    const g = await api("/api/live/guide?" + new URLSearchParams({ at: Date.now(), hours: 3, limit: 300, radio: "only" })).catch(() => null);
    const list = g?.channels ?? [];
    const me = await api("/api/me").catch(() => ({})), isAdmin = canManage(me);
    const sels = [...new Set(list.map((c) => c.group))].filter(Boolean);
    let grp = "";
    const body = h("div", { class: "radios" });
    const songs = new Map();
    const draw = () => body.replaceChildren(...list.filter((c) => !grp || c.group === grp).map((c) => {
      const now = c.slots.find((s) => s.start <= Date.now() && Date.now() < s.stop), on = player.item?.id === "live" + c.id;
      const line = h("small", null, songs.get(c.id) || now?.title || c.group || "");
      return h("button", { class: "radio" + (on ? " on" : ""), "data-id": c.id, onclick: () => { player.tuneLive({ id: c.id, number: c.number, name: c.name, group: c.group }, list); player.setMode("mini"); setTimeout(draw, 400); } },
        c.logo ? h("img", { src: c.logo, alt: "", loading: "lazy", referrerPolicy: "no-referrer" }) : h("span", { class: "rlogo" }, c.name.slice(0, 1)),
        h("span", { class: "rt" }, h("strong", null, c.name), line), on ? h("i", { class: "eq" }) : null);
    })) || watch();
    const poll = async () => { const id = String(player.item?.id ?? "").startsWith("live") ? Number(String(player.item.id).slice(4)) : 0; if (id && list.some((c) => c.id === id)) { const r = await api(`/api/live/channels/${id}/nowplaying`).catch(() => null); if (r?.title && songs.get(id) !== r.title) { songs.set(id, r.title); draw(); } } };
    // Songs for the cards on screen, three probes at a time (each one opens a connection to the station); each station is asked once per visit.
    const tried = new Set(), queue = [];
    let busy = 0;
    const pump = () => { while (busy < 3 && queue.length) { const id = queue.shift(); busy++; api(`/api/live/channels/${id}/nowplaying`).then((r) => { if (r?.title) { songs.set(id, r.title); const s = body.querySelector(`[data-id="${id}"] small`); if (s) s.textContent = r.title; } }).catch(() => {}).finally(() => { busy--; pump(); }); } };
    const io = new IntersectionObserver((es) => { for (const e of es) { const id = Number(e.target.dataset.id); if (e.isIntersecting && !tried.has(id)) { tried.add(id); queue.push(id); } } pump(); });
    const watch = () => body.querySelectorAll(".radio").forEach((b) => io.observe(b));
    const t = setInterval(poll, 15_000); poll(); leave = () => { clearInterval(t); io.disconnect(); };
    draw();
    return h("div", null, h("h1", null, "Music"), musicTabs("radio"),
      list.length ? h("div", null, isAdmin ? h("div", { class: "actions" }, btn("Check stations", "", async () => {
          toast("Checking stations, this takes a minute…");
          try { const r = await api("/api/live/radio/check", { method: "POST", body: {} }); toast(r.hidden.length ? `Hid ${r.hidden.length} of ${r.checked} dead stations` : `All ${r.checked} stations answer`); if (r.hidden.length) route(); } catch (e) { toast(e.message); }
        }), h("span", { class: "note" }, "Hides stations whose stream does not answer.")) : null, sels.length > 1 ? h("div", { class: "actions" }, h("select", { "aria-label": "Group", onchange: (e) => { grp = e.target.value; draw(); } }, h("option", { value: "" }, "All stations"), sels.map((s) => h("option", { value: s }, s)))) : null, body)
        : empty("No radio stations yet. Add an M3U live source whose entries have group-title \"Radio ...\" (Settings, Live TV)."));
  },

  // Music videos / home videos: plain grids of files from libraries with that category; the card plays the video.
  async musicvideos() { return sideVideos("music", "Music videos", "musicvideos", "No music videos yet. Add a library with the Music videos category (files named \"Artist - Title\") in Settings, then scan."); },

  async homevideos() { return sideVideos("home", "Home videos", "homevideos", "No home videos yet. Add a library with the Home videos category in Settings, then scan. They are listed newest first and are never looked up online."); },

  async games() {
    const cat = sessionStorage.getItem("hmp_cat_games") || "";
    const list = await api("/api/games" + (cat ? "?cat=" + cat : ""));
    return h("div", null, h("h1", null, "Photos, comics and games"), libraryTabs("games"), catChips("games", cat, (v) => { try { sessionStorage.setItem("hmp_cat_games", v || ""); } catch { /* ignore */ } route(); }), list.length ? h("div", { class: "grid" }, list.map((g) =>
      h("a", { class: "card", href: "#/game/" + g.id },
        h("div", { class: "poster" }, h("span", { class: "ph" }, g.title)),
        h("div", { class: "ct" }, g.title), h("div", { class: "cs" }, g.system + (g.hasState ? " · saved" : ""))))) : empty("No games yet. Add a library with the Games category (ROM files you own) in Settings, then scan. See the README for installing the emulator."));
  },

  // The emulator runs in its own page (emu.html) inside a frame, so leaving the game frees it completely.
  async game(id) {
    const g = await api("/api/games/" + id);
    const f = h("iframe", { class: "emu", allow: "autoplay; gamepad; fullscreen", src: `emu.html?id=${g.id}` });
    return h("div", null, h("div", { class: "rbar" }, h("a", { class: "btn pill", href: "#/games" }, "Games"), h("strong", { class: "rtitle" }, g.title + " · " + g.system)), f);
  },

  // Opened by scanning the QR code on a device that is waiting to be paired.
  async approve(code, session) {
    const [me, profiles, host] = await Promise.all([session.api("/api/me"), session.api("/api/profiles").catch(() => null), session.api("/api/host").catch(() => null)]);
    if (host?.capabilities) return empty("Approve this device in the native Server settings on the host.");
    if (me.profileKids !== false || me.locked !== false) return empty("Use an unlocked adult profile to approve devices.");
    const forProfile = h("select", { "aria-label": "Profile for the new device" }, (profiles ?? []).map((p) => h("option", { value: p.id }, p.name)));
    const out = h("p", { class: "note" });
    return h("div", { class: "login-card" }, h("h1", null, "Approve this device?"), h("p", null, "A device is waiting with code ", h("strong", null, code), ". Only approve it if you started pairing just now."),
      me.kind === "admin" && profiles ? forProfile : null,
      btn("Approve", "primary", async () => {
        try { const r = await session.action("/api/pair/approve", { method: "POST", body: { code, profileId: Number(forProfile.value || 1) } }); toast(`Approved ${r.name ?? "device"}`); location.hash = "#/"; }
        catch (e) { out.textContent = e.message; }
      }), out);
  },

  async comics() {
    const cat = sessionStorage.getItem("hmp_cat_comics") || "";
    const list = await api("/api/comics" + (cat ? "?cat=" + cat : ""));
    return h("div", null, h("h1", null, "Photos, comics and games"), libraryTabs("comics"), catChips("comics", cat, (v) => { try { sessionStorage.setItem("hmp_cat_comics", v || ""); } catch { /* ignore */ } route(); }), list.length ? h("div", { class: "grid" }, list.map((c) =>
      h("a", { class: "card", href: "#/comic/" + c.id },
        h("div", { class: "poster", style: c.cover ? { backgroundImage: `url(${c.cover})` } : {} }, c.cover ? null : h("span", { class: "ph" }, c.title), c.page > 0 ? h("div", { class: "bar" }, h("i", { style: { width: Math.min(100, ((c.page + 1) / c.pages) * 100) + "%" } })) : null),
        h("div", { class: "ct" }, c.title), h("div", { class: "cs" }, `${c.pages} pages`)))) : empty("No comics yet. Add a library with the Comics category (.cbz files) in Settings, then scan."));
  },

  // Comic reader: one page at a time; click the right/left half or use the arrow keys. The page is saved per profile.
  async comic(id) {
    const revision = routeRevision, profile = getProfile(), token = getToken();
    const path = "/api/comics/" + id;
    const c = await api(path);
    let n = c.page, timer = 0, latest = c, renewal;
    const img = h("img", { class: "cpage", alt: "" }), label = h("span", { class: "note" });
    const renew = async (page, failedBase) => {
      if (latest.base === failedBase) {
        renewal ??= api(path).then((fresh) => { latest = fresh; }).finally(() => { renewal = null; });
        await renewal;
      }
      return page < latest.pages ? latest.base + page : null;
    };
    const show = (to) => {
      n = Math.max(0, Math.min(c.pages - 1, to));
      const page = n, base = latest.base;
      showSignedImage(img, base + page, () => renew(page, base));
      label.textContent = `Page ${page + 1} of ${c.pages}`;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (profile === getProfile() && token === getToken()) api(path + "/progress", { method: "PUT", body: { page } }).catch(() => {});
      }, 800);
      if (page + 1 < c.pages) new Image().src = base + (page + 1);
    };
    const key = (e) => { if (e.key === "ArrowRight") show(n + 1); else if (e.key === "ArrowLeft") show(n - 1); };
    img.addEventListener("click", (e) => show(e.offsetX > img.clientWidth / 2 ? n + 1 : n - 1));
    if (revision === routeRevision) {
      leave = () => {
        img.onerror = null;
        document.removeEventListener("keydown", key);
      };
      document.addEventListener("keydown", key);
      show(n);
    }
    return h("div", { class: "reader" }, h("div", { class: "rbar" }, h("a", { class: "btn pill", href: "#/comics" }, "Comics"), h("strong", { class: "rtitle" }, c.title),
      h("button", { class: "btn pill", onclick: () => show(n - 1) }, "Previous"), label, h("button", { class: "btn pill", onclick: () => show(n + 1) }, "Next")), h("div", { class: "cwrap" }, img));
  },

  async books() {
    const cat = sessionStorage.getItem("hmp_cat_books") || "";
    const list = await api("/api/books" + (cat ? "?cat=" + cat : ""));
    return h("div", null, h("h1", null, "Books"), catChips("books", cat, (v) => { try { sessionStorage.setItem("hmp_cat_books", v || ""); } catch { /* ignore */ } route(); }), coverflow(list.map((b) => ({ art: b.cover, title: b.title, sub: b.author, href: "#/book/" + b.id }))), list.length ? h("div", { class: "grid" }, list.map((b) =>
      h("a", { class: "card", href: "#/book/" + b.id },
        h("div", { class: "poster", style: b.cover ? { backgroundImage: `url(${b.cover})` } : {} }, b.cover ? null : h("span", { class: "ph" }, b.title), b.pct > 0 ? h("div", { class: "bar" }, h("i", { style: { width: b.pct * 100 + "%" } })) : null),
        h("div", { class: "ct" }, b.title), h("div", { class: "cs" }, [b.author, b.format.toUpperCase()].filter(Boolean).join(" · "))))) : empty("No books yet. Put .epub or .pdf files in your media folder and scan the library."));
  },

  // EPUB: one chapter at a time in a script-free iframe (the server also forbids scripts); position is saved per profile as "chapter:fraction".
  async book(id) {
    const path = "/api/books/" + id;
    const revision = routeRevision, profile = getProfile(), token = getToken();
    const isCurrent = () => revision === routeRevision && profile === getProfile() && token === getToken();
    const b = await api(path);
    const back = h("a", { class: "btn pill", href: "#/books" }, "Books");
    if (b.format === "pdf") {
      const frame = h("iframe", { class: "rframe", title: b.title });
      const lifetime = new AbortController();
      if (isCurrent()) {
        leave = () => lifetime.abort();
        void (async () => {
          try {
            const { signal } = lifetime;
            let file = b.file;
            if (file) {
              const probe = await fetch(file, { method: "HEAD", cache: "no-store", signal });
              if (!isCurrent()) return;
              if (probe.status === 401) file = (await api(path, { signal })).file;
            }
            if (file && isCurrent()) frame.src = file;
            else if (isCurrent()) toast("Could not open this PDF.");
          } catch {
            if (isCurrent()) toast("Could not open this PDF.");
          }
        })();
      }
      return h("div", { class: "reader" }, h("div", { class: "rbar" }, back, h("strong", null, b.title)), frame);
    }
    const prefs = (() => { try { return { size: 110, theme: "dark", ...JSON.parse(localStorage.getItem("hmp_reader") || "{}") }; } catch { return { size: 110, theme: "dark" }; } })();
    const save = () => { try { localStorage.setItem("hmp_reader", JSON.stringify(prefs)); } catch { /* ignore */ } };
    const THEMES = { dark: ["#121212", "#e6e6e6", "#8ab4ff"], sepia: ["#f4ecd8", "#3b3224", "#8a4b08"], light: ["#ffffff", "#1a1a1a", "#0b57d0"] };
    let [ch, frac] = (b.loc || "0:0").split(":").map(Number);
    if (!(ch >= 0 && ch < b.spine.length)) ch = 0;
    if (!(frac >= 0 && frac <= 1)) frac = 0;
    const frame = h("iframe", { class: "rframe", sandbox: "allow-same-origin", title: b.title });
    const label = h("span", { class: "note" });
    const style = () => { const [bg, fg, link] = THEMES[prefs.theme] || THEMES.dark; frame.style.background = bg;
      return `html{background:${bg}}body{background:${bg};color:${fg};font:${prefs.size}%/1.6 Georgia,serif;max-width:40em;margin:0 auto;padding:24px 18px 80px}a{color:${link}}img,svg,video{max-width:100%;height:auto}`; };
    const lifetime = new AbortController();
    let timer = 0, bookBase = b.base, chapter, displayed, renewal;
    if (isCurrent()) leave = () => {
      clearTimeout(timer);
      lifetime.abort();
    };
    const doc = () => frame.contentDocument;
    // The chapter may be XHTML without a <head>, so the style goes on the root element.
    const applyStyle = () => { const d = doc(); if (!d?.documentElement) return; d.getElementById("hmp-style")?.remove(); d.documentElement.append(h("style", { id: "hmp-style" }, style())); };
    const scroller = () => doc()?.scrollingElement;
    const where = () => { const e = scroller(); return e && e.scrollHeight > e.clientHeight ? e.scrollTop / (e.scrollHeight - e.clientHeight) : 0; };
    const persist = () => {
      if (!isCurrent()) return;
      const position = chapter === displayed ? where() : chapter.fraction;
      api(path + "/progress", { method: "PUT", body: { loc: `${ch}:${position.toFixed(4)}`, pct: (ch + position) / b.spine.length } }).catch(() => {});
    };
    const open = (i, fraction = 0) => {
      clearTimeout(timer);
      ch = Math.max(0, Math.min(b.spine.length - 1, i));
      const member = b.spine[ch]?.split("/").map(encodeURIComponent).join("/");
      if (member) {
        chapter = { base: bookBase, member, fraction, probed: false };
        frame.src = bookBase + member;
      }
      label.textContent = `Chapter ${ch + 1} of ${b.spine.length}`;
      toc.value = String(tocIndex(ch));
    };
    const tocIndex = (i) => { let best = 0; b.toc.forEach((t, k) => { const at = b.spine.indexOf(t.href); if (at >= 0 && at <= i) best = k; }); return best; };
    const toc = h("select", { "aria-label": "Chapters", onchange: () => { const at = b.spine.indexOf(b.toc[+toc.value]?.href); if (at >= 0) open(at); } }, b.toc.map((t, i) => h("option", { value: i }, t.title || "Chapter " + (i + 1))));
    const renew = async (entry) => {
      if (entry.probed) return;
      entry.probed = true;
      try {
        // A rejected iframe can render JSON or a browser error page.
        const { signal } = lifetime;
        const probe = await fetch(entry.base + entry.member, { method: "HEAD", cache: "no-store", signal });
        if (probe.status !== 401 || !isCurrent() || chapter !== entry) return;
        if (bookBase === entry.base) {
          renewal ??= api(path, { signal }).then(fresh => {
            if (fresh.base) bookBase = fresh.base;
          }).finally(() => { renewal = null; });
          await renewal;
        }
        if (isCurrent() && chapter === entry && bookBase !== entry.base) frame.src = bookBase + entry.member;
      } catch {
        if (isCurrent() && chapter === entry) toast("Could not reload this chapter.");
      }
    };
    const go = (d) => () => { open(ch + d); if (chapter) persist(); };
    frame.addEventListener("load", () => {
      if (!chapter || !isCurrent()) return;
      const entry = chapter, d = doc();
      if (!d || d.contentType === "application/json") { void renew(entry); return; }
      if (d.URL === "about:blank") return;
      displayed = entry;
      applyStyle();
      const e = scroller();
      if (e && entry.fraction) e.scrollTop = entry.fraction * (e.scrollHeight - e.clientHeight);
      entry.fraction = 0;
      d.addEventListener("scroll", () => {
        if (chapter !== entry || !isCurrent()) return;
        clearTimeout(timer);
        timer = setTimeout(persist, 1500);
      });
      d.addEventListener("keydown", (ev) => {
        if (chapter !== entry || !isCurrent()) return;
        if (ev.key === "ArrowRight") go(1)();
        else if (ev.key === "ArrowLeft") go(-1)();
      });
    });
    const sizeBtn = (label, d) => h("button", { class: "btn pill", "aria-label": label === "A+" ? "Larger text" : "Smaller text", onclick: () => { prefs.size = Math.max(70, Math.min(220, prefs.size + d)); save(); applyStyle(); } }, label);
    const theme = h("select", { "aria-label": "Theme", onchange: () => { prefs.theme = theme.value; save(); applyStyle(); } }, ["dark", "sepia", "light"].map((t) => h("option", { value: t }, t[0].toUpperCase() + t.slice(1))));
    theme.value = prefs.theme;
    style();
    open(ch, frac);
    return h("div", { class: "reader" }, h("div", { class: "rbar" }, back, h("strong", { class: "rtitle" }, b.title), b.toc.length ? toc : null,
      h("button", { class: "btn pill", onclick: go(-1) }, "Previous"), label, h("button", { class: "btn pill", onclick: go(1) }, "Next"), sizeBtn("A−", -10), sizeBtn("A+", 10), theme), frame);
  },
  async watchlist() { const l = await api("/api/watchlist"); return h("div", null, h("h1", null, "Watchlist"), l.length ? h("div", { class: "grid" }, l.map((i) => card(i))) : empty("Nothing saved.", "Use “Watchlist” on a title page, or the + on a poster.", "list")); },
  // Works with no server: reads the local index only.
  async downloads() {
    const owner = offline.currentOwner(), l = offline.list(owner), gb = (n) => (n / 1024 ** 3).toFixed(2);
    const lim = h("select", { "aria-label": "Download limit", onchange: () => { offline.setQuota(Number(lim.value)); route(); } },
      [1, 2, 5, 10, 20].map((g) => h("option", { value: g * 1024 ** 3, selected: offline.quota() === g * 1024 ** 3 }, g + " GB")));
    return h("div", null, h("h1", null, "Downloads"), h("p", { class: "cs" }, `${gb(offline.used(owner))} GB of `, lim, ` used. Items expire after 30 days.`),
      l.length ? h("div", { class: "list" }, l.map((e) => h("div", { class: "mi" },
        h("button", { class: "mi", onclick: () => {
          if (owner === offline.currentOwner()) play({ ...e, offline: true }, { session: owner.session });
        } }, h("span", null, e.title), h("span", { class: "grow" }), h("small", null, [epLabel(e), fmtBytes(e.size)].filter(Boolean).join(" · "))),
        btn("Remove", "", async () => { await offline.remove(e, owner); route(); })))) : empty("Nothing saved. Open a title and use Download."));
  },

  async recordings(_arg, session) {
    const { recordings, rules } = await session.api("/api/recordings");
    const remove = async (path, question, feedback) => {
      if (!confirm(question)) return;
      try {
        await session.action(path, { method: "DELETE" });
        if (session.isCurrent()) { toast(feedback); route(); }
      } catch (e) { toast(e.message); }
    };
    const when = (r) => new Date(r.start).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" });
    const label = { scheduled: "Scheduled", recording: "Recording now", done: "Saved to library", failed: "Failed", cancelled: "Cancelled" };
    return h("div", null, h("h1", null, "Recordings"),
      recordings.length ? h("div", { class: "list" }, recordings.map((r) => {
        const cancel = r.action ? r.action === "cancel" : r.status === "scheduled" || r.status === "recording";
        const action = cancel ? "Cancel recording" : "Remove from list";
        return h("div", { class: "mi recording-row" },
          h("span", null, r.title), h("span", { class: "grow" }), h("small", null, [r.channel, when(r), label[r.status] + (r.error ? ": " + r.error : "")].join(" · ")),
          btn(action, "", () => remove("/api/recordings/" + r.id, cancel ? `Cancel the recording of “${r.title}”?` : `Remove “${r.title}” from the recordings list?`, cancel ? "Recording cancelled" : "Recording removed")));
      })) : empty("Nothing scheduled. Pick a programme in the TV guide and choose Record."),
      rules.length ? h("div", null, h("h2", null, "Every airing"), h("div", { class: "list" }, rules.map((r) => h("div", { class: "mi recording-row" }, h("span", null, r.title), h("span", { class: "grow" }), h("small", null, [r.channel, r.keep ? "keep newest " + r.keep : "", r.deleteWatched ? "delete after watching" : ""].filter(Boolean).join(" · ")),
        btn("Stop recording every airing", "", () => remove("/api/recordings/rules/" + r.id, `Stop recording future airings of “${r.title}”?`, "Recording rule stopped")))))) : null);
  },

  async activity() {
    const { now, recent } = await api("/api/activity");
    const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : new Date(t).toLocaleDateString(); };
    const ep = (r) => r.season != null ? ` S${r.season}E${r.episode}` : "";
    return h("div", null, h("h1", null, "Activity"),
      h("h2", null, "Playing now"),
      now.length ? h("div", { class: "list" }, now.map((p) => h("div", { class: "mi" }, h("span", null, p.title), h("span", { class: "grow" }), h("small", null, `${p.profile} · ${p.device} · started ${ago(p.since)}`)))) : empty("Nobody is playing anything."),
      h("h2", null, "Recently watched"),
      recent.length ? h("div", { class: "list" }, recent.map((r) => h("div", { class: "mi" }, h("span", null, r.title + ep(r)), h("span", { class: "grow" }), h("small", null, `${r.profile} · ${r.watched ? "finished" : r.duration ? Math.round((r.pos / r.duration) * 100) + "%" : ""} · ${ago(r.updated)}`)))) : empty("No watch history yet."));
  },

  async history(_arg, session) {
    const l = await session.api("/api/history");
    const remove = async (suffix = "", message) => {
      try {
        await session.action("/api/history" + suffix, { method: "DELETE" });
        if (session.isCurrent()) { if (message) toast(message); route(); }
      } catch (e) { toast(e.message); }
    };
    const clear = btn("Clear history", "", () => {
      if (confirm("Clear all watch history? Resume positions are forgotten too.")) remove("", "History cleared");
    });
    const cell = (i) => h("div", { class: "hcell" }, card(i), h("button", { class: "hx", type: "button", title: "Remove from history", "aria-label": "Remove from history", onclick: () => remove("/" + i.id) }, "×"));
    return h("div", null, h("div", { class: "sechead" }, h("h1", null, "History"), l.length ? clear : null), l.length ? h("div", { class: "grid" }, l.map(cell)) : empty("Nothing watched yet.", "Titles you play show up here so you can pick up where you left off.", "clock"));
  },

  async search(q, session) {
    q ??= "";
    const [account, r] = await Promise.all([
      session.api("/api/me").catch(() => null),
      q.trim() ? session.api("/api/search?q=" + encodeURIComponent(q)) : { items: [], shows: [] },
    ]);
    const RK = Number.isSafeInteger(account?.profile) ? `hmp_recent_searches_${account.profile}` : null;
    const recent = () => { try { return RK ? JSON.parse(localStorage.getItem(RK) || "[]") : []; } catch { return []; } };
    if (RK && session.isCurrent() && q.trim() && (r.items.length || r.shows.length)) {
      try { localStorage.setItem(RK, JSON.stringify([q.trim(), ...recent().filter((x) => x.toLowerCase() !== q.trim().toLowerCase())].slice(0, 8))); } catch { /* ignore */ }
    }
    const NAMES = { movie: "Movies", track: "Songs", book: "Books" };
    const groups = [["Shows", r.shows]];
    for (const i of r.items) { const n = NAMES[i.type] || "Other"; (groups.find((g) => g[0] === n) || groups[groups.push([n, []]) - 1])[1].push(i); }
    const found = groups.filter(([, l]) => l.length);
    return h("div", null, h("h1", null, q ? `Results for “${q}”` : "Search"),
      !q.trim() && recent().length ? h("div", { class: "recent" }, h("span", { class: "note" }, "Recent"), recent().map((x) => h("a", { class: "btn pill", href: "#/search/" + encodeURIComponent(x) }, x)),
        h("button", { class: "linkish", onclick: () => { if (!session.isCurrent()) return; try { localStorage.removeItem(RK); } catch { /* ignore */ } route(); } }, "Clear")) : null,
      found.length ? found.map(([n, l]) => h("section", null, h("h2", { class: "sec" }, `${n} (${l.length})`), h("div", { class: "grid" }, l.map((i) => card(i))))) : empty(q ? "No matches." : "Type in the search box."),
      q.trim() && canBrowse() ? h("p", { class: "note" }, "Not here? ", h("a", { href: "#/requests/" + encodeURIComponent(q.trim()) }, `Request “${q.trim()}”`)) : null);
  },

  // Titles people would like to have. Everyone sees their own; the admin sees and decides all.
  async requests(arg, session) {
    const { items, manage } = await session.api("/api/requests");
    const act = async (path, options, done) => {
      try { await session.action("/api/requests" + path, options); toast(done); if (session.isCurrent()) route(); } catch (e) { toast(e.message); }
    };
    const title = h("input", { placeholder: "Movie or series", maxLength: 200, required: true, value: arg || "", "aria-label": "Title" });
    const year = h("input", { type: "number", min: 1880, max: 2100, placeholder: "Year (optional)", "aria-label": "Year" });
    const form = h("form", { class: "actions", onsubmit: (e) => {
      e.preventDefault();
      act("", { method: "POST", body: { title: title.value, year: year.value ? Number(year.value) : null } }, "Request sent");
    } }, title, year, h("button", { class: "btn primary", type: "submit" }, "Request"));
    const STATUS = { open: "Waiting", approved: "Approved", declined: "Declined" };
    return h("div", null, h("h1", null, "Requests"),
      h("section", { class: "panel" }, h("p", { class: "note" }, manage ? "Titles that people asked for. Approving tells them that you will add it; Nerdflix downloads nothing." : "Ask for a movie or series that is missing. The admin of this server decides."), form),
      items.length ? h("div", { class: "eps" }, items.map((r) => h("div", { class: "ep" },
        h("span", { class: "et" }, r.title + (r.year ? ` (${r.year})` : "")),
        h("span", { class: "ed" }, [manage && r.profile, r.available ? "In the library" : STATUS[r.status], new Date(r.created).toLocaleDateString()].filter(Boolean).join(" · ")),
        r.available ? h("a", { class: "btn pill", href: "#/search/" + encodeURIComponent(r.title) }, "Find") : null,
        manage && !r.available && r.status !== "approved" ? btn("Approve", "pill", () => act("/" + r.id, { method: "PUT", body: { status: "approved" } }, "Approved")) : null,
        manage && !r.available && r.status !== "declined" ? btn("Decline", "pill", () => act("/" + r.id, { method: "PUT", body: { status: "declined" } }, "Declined")) : null,
        btn("Remove", "pill", () => act("/" + r.id, { method: "DELETE" }, "Removed"))))) : empty("No requests yet."));
  },

  async settings(arg, session, setLeave) {
    // On Nerdflix OS the controls of the device show at once, without preparing every other tab first.
    if (arg === "device" && onDevice()) {
      const me = await session.api("/api/me");
      return h("div", null, h("h1", null, "Settings"), h("div", { class: "settings-nav", role: "group", "aria-label": "Settings sections" },
        h("button", { class: "btn on", type: "button", "aria-pressed": "true" }, "Device"), h("a", { class: "btn", href: "#/settings/account-profiles" }, "All other settings")),
      h("div", { class: "settings-pane", dataset: { tab: "Device" } }, ...devicePanels(me.kind === "admin" && me.profileKids === false && me.locked === false)));
    }
    const optional = load => Promise.resolve().then(load).catch(() => null);
    const soft = path => optional(() => session.api(path));
    const [me, devices, home, prefs, issues, profiles, host, pin] = await Promise.all([
      session.api("/api/me"), soft("/api/devices"), soft("/api/home"), soft("/api/settings"),
      soft("/api/library/issues"), soft("/api/profiles"), soft("/api/host"), soft("/api/pin"),
    ]);
    const embedded = !!host?.capabilities;
    const can = (name) => !host?.capabilities || !!host.capabilities[name]; // a hosted device offers each panel its hardware can back
    const adult = me.profileKids === false && me.locked === false;
    const admin = adult && me.kind === "admin" && !!profiles;
    const mgr = admin || adult && me.kind === "manager";
    const allowed = await libraryLinkAllowed(session, me, pin);
    const out = h("pre", { class: "log" });
    const run = (label, path) => btn(label, "", async (e) => {
      const b = e.currentTarget; b.disabled = true; out.textContent = label + "…";
      try { out.textContent = JSON.stringify(await api(path, { method: "POST" }), null, 2); } catch (err) { out.textContent = err.message; }
      b.disabled = false;
    });
    const forProfile = h("select", { "aria-label": "Profile for the new device" }, (profiles ?? []).map((p) => h("option", { value: p.id }, p.name)));
    const code = h("input", { placeholder: "6-digit code", inputMode: "numeric", maxLength: 6, autocomplete: "one-time-code", "aria-label": "Pairing code", "aria-describedby": "pair-status" });
    const s = home?.stats;
    const tab = (name, ...panels) => h("div", { class: "settings-pane", dataset: { tab: name } }, ...panels);
    const pairStatus = h("p", { id: "pair-status", class: "note", role: "status" });
    const pairSubmit = h("button", { class: "btn primary", type: "submit" }, "Approve device");
    const pairForm = h("form", { class: "actions", noValidate: true, onsubmit: async (event) => {
      event.preventDefault();
      if (pairSubmit.disabled) return;
      code.removeAttribute("aria-invalid");
      if (!/^\d{6}$/.test(code.value.trim())) {
        code.setAttribute("aria-invalid", "true");
        pairStatus.textContent = "Enter the 6-digit pairing code shown on the new device.";
        code.focus();
        return;
      }
      pairSubmit.disabled = true;
      pairStatus.textContent = "Approving device…";
      try {
        const r = await session.action("/api/pair/approve", { method: "POST", body: { code: code.value.trim(), profileId: Number(forProfile.value || 1) } });
        if (session.isCurrent()) { toast(`Approved ${r.name ?? "device"}`); route(); }
      } catch (e) { pairStatus.textContent = e.message; }
      finally { pairSubmit.disabled = false; }
    } }, code, admin ? forProfile : null, pairSubmit);
    const pairPanel = adult && h("section", {
      class: arg === "pair-device" ? "panel route-focus" : "panel",
      id: "pair-device", tabIndex: arg === "pair-device" ? -1 : null, "aria-labelledby": "pair-heading",
    }, h("h2", { class: "sec", id: "pair-heading" }, "Pair a device"),
      h("p", { class: "note" }, "Choose “Pair this device” on your new device. Approve its code here to give it access to this server."),
      embedded ? hostSettingsButton(session) || h("p", { class: "note" }, "Approve the code in Server settings on the hosting app.") : [pairForm, pairStatus]);
    const remotePanels = admin && can("exposure") ? await optional(remoteSettings) : null;
    const panes = [
    tab("Account & profiles",
      admin && can("admin") && profilesPanel(profiles), admin && can("admin") && pin && pinPanel(pin.set),
      h("section", { class: "panel" }, secHead("This browser"), btn("Sign out this browser", "", () => { setToken(null); location.reload(); }))),
    tab("Appearance & playback", adult && dockPanel(session), adult && navigationPanel(session), adult && displayPanel(session), adult && await optional(() => languagesPanel(session)),
      adult && can("admin") && prefs && languagePanel(prefs), levelingPanel(admin && can("admin")), equalizerPanel(),
      admin && can("admin") ? await optional(async () => scrobblePanel(await session.api("/api/scrobble"))) : null),
    onDevice() ? tab("Device", ...devicePanels(admin && can("admin"))) : null,
    tab("My libraries",
      s && h("section", { class: "panel" }, secHead("Library"),
        h("p", { class: "note" }, `${s.items} items · ${s.movies} movies · ${s.shows} shows · ${s.music} tracks · ${fmtBytes(s.bytes)} · ${Math.round(s.durationSec / 3600)} h`),
        h("p", { class: "note" }, [s.source && `Source: ${s.source}`, s.disk && `${fmtBytes(s.disk.free)} free of ${fmtBytes(s.disk.total)}`].filter(Boolean).join(" · ")),
        mgr && h("div", { class: "actions" }, !embedded && run("Scan library", "/api/scan"), can("admin") && run("Refresh metadata", "/api/metadata/refresh"), !embedded && run("Detect intros", "/api/library/detect-markers")), out),
      mgr && !embedded ? await optional(() => librariesPanel(arg === "add-library")) : null,
      mgr && can("writableMedia") ? await optional(uploadPanel) : null,
      admin ? await optional(() => webSourcesPanel(session, can("platformHelpers"))) : null,
      admin && can("writableMedia") ? await optional(() => copyServersPanel(session)) : null,
      admin && !embedded ? await optional(() => trashPanel(session)) : null,
      issues && issuesPanel(issues), mgr && can("admin") ? duplicatesPanel() : null),
    tab("Servers & devices", pairPanel, serverSettings(allowed, host, session, setLeave),
      adult && can("admin") && devices && h("section", { class: "panel" }, secHead("Devices"),
        devices.length ? h("div", { class: "eps" }, devices.map((d) => h("div", { class: "ep" }, h("span", { class: "et" }, d.name + (d.admin === 1 ? " (admin)" : d.admin === 2 ? " (manager)" : ""), d.id === me.id ? h("span", { class: "chip", style: { marginLeft: "8px" } }, "This device") : null), h("span", { class: "ed" }, d.last_seen ? "seen " + new Date(d.last_seen).toLocaleDateString() : ""),
          admin ? btn("Rename", "pill", async () => { const n = prompt("Rename device", d.name); if (!n?.trim()) return; try { await session.action("/api/devices/" + d.id, { method: "PUT", body: { name: n } }); route(); } catch (e) { toast(e.message); } }) : null,
          admin ? devProfile(d, profiles) : null, admin ? devShared(d) : null, admin && me.root ? h("select", { "aria-label": "Role of " + d.name, onchange: async (e) => { const r = e.target.value; if (r !== "admin" || confirm(`Give “${d.name}” full admin rights? It can manage the server like you.`)) { await api("/api/devices/" + d.id, { method: "PUT", body: { role: r } }); } route(); } }, [["device", "Device"], ["manager", "Manager"], ["admin", "Admin"]].map(([v, t]) => h("option", { value: v, selected: (d.admin === 1 ? "admin" : d.admin === 2 ? "manager" : "device") === v }, t))) : d.admin ? h("span", { class: "ed" }, d.admin === 2 ? "manager" : "admin") : null, admin ? btn("Revoke", "", async () => { await api("/api/devices/" + d.id, { method: "DELETE" }); route(); }) : null))) : h("p", { class: "note" }, "No paired devices.")), remotePanels),
    mgr && (!embedded || host.capabilities.dvr) ? tab("Live TV",
      !embedded && await optional(channelsPanel),
      await optional(() => liveSourcesPanel(admin && !embedded)),
      admin && can("platformHelpers") && await optional(() => vpnPanel(session)),
      admin && can("exposure") && await optional(sharingAppsPanel)) : null,
    tab("Advanced",
      h("section", { class: "panel" }, secHead("Shortcuts"), h("div", { class: "actions" },
        h("a", { class: "btn", href: "#/browser" }, "Browser"), h("a", { class: "btn", href: "#/device" }, "On this device"))),
      h("section", { class: "panel" }, secHead("This app"),
        btn("Reload app (clear cache)", "", async () => { try { for (const r of await navigator.serviceWorker?.getRegistrations() ?? []) await r.unregister(); for (const k of await caches?.keys() ?? []) if (k.startsWith("hmp-shell-")) await caches.delete(k); } catch { /* ignore */ } location.reload(); })),
      h("section", { class: "panel" }, secHead("Casting"),
        h("p", { class: "note" }, "Cast uses Chrome's cast button on the player. The server must be reachable from the TV: set BIND=0.0.0.0 (and PUBLIC_URL when running in Docker). Casts are limited to H.264/AAC at up to 1080p.")),
      tmdbNote(),
      admin && can("admin") && await optional(async () => keysPanel(await session.api("/api/keys"))),
      admin && can("admin") && await optional(async () => subtitleProviderPanel(await session.api("/api/captions/provider"), session)),
      admin && can("exposure") && await optional(async () => dnsPanel(await session.api("/api/dns"))),
      admin && can("admin") && backupPanel())].filter(Boolean);
    const names = panes.map(pane => pane.dataset.tab);
    const slug = name => name.toLowerCase().replaceAll(" & ", " ").replaceAll(" ", "-");
    const legacy = {
      general: "Advanced", customize: "Appearance & playback", audio: "Appearance & playback",
      library: "My libraries", "add-library": "My libraries", servers: "Servers & devices",
      "pair-device": "Servers & devices", remote: "Servers & devices", profiles: "Account & profiles", channels: "Live TV",
    };
    const saved = sessionStorage.getItem("hmp_settab");
    const current = legacy[arg] ?? names.find(name => slug(name) === arg) ?? legacy[saved?.toLowerCase()] ?? saved;
    const bar = h("div", { class: "settings-nav", role: "group", "aria-label": "Settings sections" });
    let selected;
    const show = name => {
      selected = name;
      try { sessionStorage.setItem("hmp_settab", name); } catch {}
      panes.forEach(pane => { pane.hidden = pane.dataset.tab !== name; });
      for (const button of bar.children) {
        const active = button.textContent === name;
        button.classList.toggle("on", active);
        button.setAttribute("aria-pressed", String(active));
      }
    };
    bar.append(...names.map(name => h("button", { class: "btn", type: "button", onclick: () => {
      show(name);
      history.replaceState(history.state, "", "#/settings/" + slug(name));
    } }, name)));
    show(names.includes(current) ? current : "Account & profiles");
    const checklist = admin && !embedded ? await optional(() => setupChecklist(devices)) : null;
    const noMatches = h("p", { class: "note", role: "status", hidden: true }, "No settings match your search.");
    const search = h("input", { type: "search", placeholder: "Search settings", "aria-label": "Search settings", class: "setsearch" });
    search.addEventListener("input", () => {
      const query = search.value.trim().toLowerCase();
      const terms = query ? query.split(/\s+/) : [];
      bar.hidden = !!query;
      if (checklist) checklist.hidden = !!query;
      let found = false;
      for (const pane of panes) {
        for (const panel of pane.children) {
          const words = (pane.dataset.tab + " " + panel.textContent).toLowerCase();
          panel.hidden = !terms.every(term => words.includes(term));
        }
        pane.hidden = query ? [...pane.children].every(panel => panel.hidden) : pane.dataset.tab !== selected;
        found ||= !pane.hidden;
      }
      noMatches.hidden = !query || found;
    });
    return h("div", null, h("h1", null, "Settings"), search, bar, checklist, noMatches, ...panes);
  },
};

// Category chips above a list: "All" plus the categories (of this type) that have at least one library. Hidden when there is nothing to choose between.
let catCache = null;
const catChips = (type, current, onpick) => {
  const box = h("div", { class: "cats" });
  (catCache ??= api("/api/categories")).then((all) => {
    const cs = all.filter((c) => c.type === type && c.used);
    if (cs.length < 2) return;
    box.append(...[{ id: "", name: "All" }, ...cs].map((c) => h("button", { class: "btn pill" + (String(current || "") === String(c.id) ? " on" : ""), onclick: () => onpick(c.id ? String(c.id) : undefined) }, c.name)));
  }).catch(() => { catCache = null; });
  return box;
};

// Settings: folders under the media root, each filed under a category; categories are yours to add (a few basic ones come pre-made).
// Upload files into a library folder (admin). One request per file with a progress bar; a scan runs when the batch is done.
async function uploadPanel() {
  const libs = await api("/api/libraries");
  if (!libs.length) return null;
  const sel = h("select", { "aria-label": "Upload to library" }, libs.map((l) => h("option", { value: l.id }, `${l.name}  (${l.path})`)));
  const input = h("input", { type: "file", multiple: true, "aria-label": "Files to upload" });
  const status = h("p", { class: "note", "aria-live": "polite" });
  const send = (file) => new Promise((ok, bad) => {
    const x = new XMLHttpRequest();
    x.open("POST", `/api/upload?library=${sel.value}&name=${encodeURIComponent(file.name)}`);
    if (getToken()) x.setRequestHeader("authorization", "Bearer " + getToken());
    x.setRequestHeader("content-type", "application/octet-stream");
    x.upload.onprogress = (e) => { if (e.lengthComputable) status.textContent = `${file.name}: ${Math.round((e.loaded / e.total) * 100)}%`; };
    x.onload = () => (x.status === 200 ? ok() : bad(new Error((() => { try { return JSON.parse(x.responseText).error; } catch { return "Error " + x.status; } })())));
    x.onerror = () => bad(new Error("connection lost"));
    x.send(file);
  });
  const go = async (b) => {
    const files = [...input.files];
    if (!files.length) return toast("Choose files first");
    b.disabled = true;
    try {
      for (const f of files) await send(f);
      status.textContent = "Scanning…"; await api("/api/scan", { method: "POST" });
      status.textContent = `Uploaded ${files.length} file${files.length > 1 ? "s" : ""}.`; input.value = "";
    } catch (e) { status.textContent = e.message; toast(e.message); }
    b.disabled = false;
  };
  return h("section", { class: "panel" }, secHead("Upload"),
    h("p", { class: "note" }, "Add files to a library folder from this device. The folder must be writable by the server (see docs/unraid.md, Uploads)."),
    h("div", { class: "actions" }, sel, input, btn("Upload", "primary", (e) => go(e.currentTarget))), status);
}
async function librariesPanel(jumpToAdd = false) {
  catCache = null;
  const [libs, cats, rem, profs] = await Promise.all([api("/api/libraries"), api("/api/categories"), api("/api/remotes").catch(() => ({ available: false, remotes: [] })), api("/api/profiles").catch(() => [])]);
  const done = (m) => { if (m) toast(m); route(); };
  const fail = (e) => toast(e.message);
  const catSelect = (value, onchange) => h("select", { "aria-label": "Category", onchange: (e) => onchange(e.target.value) },
    h("option", { value: "" }, "No category (everything)"), cats.map((c) => h("option", { value: c.id, selected: String(c.id) === String(value ?? "") }, `${c.name} (${c.type})`)));

  const pick = { path: "", name: "", cat: "" };
  const where = h("code", null, "(choose a folder)");
  const dirs = h("div", { class: "eps" });
  const browse = async (p) => {
    const r = await api("/api/libraries/browse" + (p ? "?path=" + encodeURIComponent(p) : "")).catch((e) => (fail(e), null));
    if (!r) return;
    pick.path = r.path; where.textContent = r.path;
    const sep = r.path.includes("\\") ? "\\" : "/";
    dirs.replaceChildren(...(r.parent ? [h("button", { class: "ep", onclick: () => browse(r.parent) }, h("span", { class: "et" }, ".."))] : []),
      ...r.dirs.map((d) => h("button", { class: "ep", onclick: () => browse(r.path.replace(/[\\/]$/, "") + sep + d) }, h("span", { class: "et" }, d))));
  };
  browse();
  const name = h("input", { placeholder: "Name (optional)", "aria-label": "Library name", oninput: (e) => (pick.name = e.target.value) });
  const newName = h("input", { placeholder: "New category, e.g. Kung Fu", "aria-label": "New category name" });
  const newType = h("select", { "aria-label": "Category type" }, [["video", "Video"], ["audio", "Music"], ["books", "Books"], ["photos", "Photos"], ["comics", "Comics"], ["games", "Games"], ["musicvideos", "Music videos"], ["homevideos", "Home videos"]].map(([v, l]) => h("option", { value: v }, l)));

  // Remote shares: the server mounts them read-only; the password goes to the server once, is stored encrypted and is never shown again.
  const FORM = { smb: [["host", "Host or IP"], ["user", "User (blank = guest)"], ["pass", "Password", 1], ["path", "Share / folder, e.g. Media"]], sftp: [["host", "Host or IP"], ["user", "User"], ["pass", "Password", 1], ["path", "Folder, e.g. /mnt/media"]],
    ftp: [["host", "Host or IP"], ["user", "User"], ["pass", "Password", 1], ["path", "Folder"]], webdav: [["url", "URL, https://..."], ["user", "User"], ["pass", "Password", 1], ["path", "Folder"]],
    s3: [["endpoint", "Endpoint (blank = AWS)"], ["access_key_id", "Access key"], ["secret_access_key", "Secret key", 1], ["path", "Bucket / folder"]] };
  const rf = { type: "smb", name: "", cat: "" };
  const fields = h("div", { class: "actions" });
  const drawFields = () => fields.replaceChildren(...FORM[rf.type].map(([k, ph, secret]) => h("input", { placeholder: ph, "aria-label": ph, type: secret ? "password" : "text", autocomplete: "off", oninput: (e) => (rf[k] = e.target.value) })));
  drawFields();
  const remotePanel = !rem.available ? h("p", { class: "note" }, "Remote shares need rclone and FUSE, which the Docker image provides (see the README).") : h("div", null,
    rem.remotes.length ? h("div", { class: "eps" }, rem.remotes.map((r) => h("div", { class: "ep" }, h("span", { class: "et" }, r.name, h("small", { class: "note" }, `  ${r.type} · ${r.status}${r.error ? " · " + r.error : ""}`)),
      r.status !== "online" ? btn("Retry", "", () => api(`/api/remotes/${r.id}/retry`, { method: "POST" }).then(() => done("Connected"), fail)) : null,
      btn("Remove", "", () => confirm(`Remove "${r.name}" and its libraries? Nothing on the share is touched.`) && api("/api/remotes/" + r.id, { method: "DELETE" }).then(() => done(), fail))))) : null,
    h("div", { class: "actions" }, h("input", { placeholder: "Name", "aria-label": "Share name", oninput: (e) => (rf.name = e.target.value) }),
      h("select", { "aria-label": "Share type", onchange: (e) => { rf.type = e.target.value; drawFields(); } }, [["smb", "SMB (Windows / NAS)"], ["sftp", "SFTP"], ["ftp", "FTP"], ["webdav", "WebDAV"], ["s3", "S3"]].map(([v, l]) => h("option", { value: v }, l))),
      catSelect("", (v) => (rf.cat = v))),
    fields,
    h("div", { class: "actions" }, btn("Connect share", "primary", () => { toast("Connecting…"); const body = { ...rf, categoryId: rf.cat ? Number(rf.cat) : undefined, library: true }; api("/api/remotes", { method: "POST", body }).then((r) => done(r.libraryError ? "Connected, but " + r.libraryError : "Connected. Run Scan library."), fail); })));

  return h("section", { class: "panel" }, secHead("Libraries"),
    h("p", { class: "note" }, "Each library is a folder. Filing it under a category (Movies, Anime, Music, Books, or your own) decides what it scans for and which filter it appears under. Folders under the media root can be added below; for a NAS or cloud share use Remote shares."),
    libs.length ? h("div", { class: "eps" }, libs.map((l) => h("div", { class: "ep" }, h("span", { class: "et" }, l.name, h("small", { class: "note" }, "  " + l.path)),
      catSelect(l.categoryId, (v) => api("/api/libraries/" + l.id, { method: "PATCH", body: { categoryId: v ? Number(v) : null } }).then(() => done("Saved. Scan to apply."), fail)),
      h("select", { "aria-label": "Who can see " + l.name, title: "Shared = every profile; or only one profile", onchange: (e) => api("/api/libraries/" + l.id, { method: "PATCH", body: { ownerProfile: e.target.value ? Number(e.target.value) : null } }).then(() => done("Saved"), fail) },
        h("option", { value: "", selected: l.ownerProfile == null }, "Shared with everyone"), profs.map((p) => h("option", { value: p.id, selected: l.ownerProfile === p.id }, "Only " + p.name))),
      btn("Rename", "", () => { const n = prompt("Library name", l.name); if (n && n.trim() && n.trim() !== l.name) api("/api/libraries/" + l.id, { method: "PATCH", body: { name: n.trim() } }).then(() => done("Renamed"), fail); }),
      btn("Remove", "", () => confirm(`Remove library "${l.name}"? Its files are hidden until you add the folder again.`) && api("/api/libraries/" + l.id, { method: "DELETE" }).then(() => done(), fail))))) : h("p", { class: "note" }, "No libraries yet. The media root is used as one when you scan."),
    h("h3", jumpToAdd ? { class: "route-focus", tabIndex: -1 } : null, "Add a library"), where, dirs,
    h("div", { class: "actions" }, name, catSelect("", (v) => (pick.cat = v)),
      btn("Add library", "primary", () => pick.path ? api("/api/libraries", { method: "POST", body: { path: pick.path, name: pick.name || undefined, categoryId: pick.cat ? Number(pick.cat) : null } }).then(() => done("Added. Run Scan library."), fail) : toast("Choose a folder first"))),
    h("h3", null, "Remote shares"), remotePanel,
    h("h3", null, "Categories"),
    h("div", { class: "chips" }, cats.map((c) => h("span", { class: "chip" }, `${c.name} · ${c.type}`, " ", h("button", { class: "x", title: "Delete category", "aria-label": "Delete " + c.name, onclick: () => confirm(`Delete category "${c.name}"? Its libraries become uncategorised.`) && api("/api/categories/" + c.id, { method: "DELETE" }).then(() => done(), fail) }, "×")))),
    h("div", { class: "actions" }, newName, newType, btn("Add category", "", () => api("/api/categories", { method: "POST", body: { name: newName.value, type: newType.value } }).then(() => done("Category added"), fail))));
}

// After a manual match: offer to rename the files to the TMDB name. Nothing happens without the OK; read-only folders are reported, not forced.
async function offerRename(mediaId, tmdbId) {
  const post = (apply) => api(`/api/media/${mediaId}/rename`, { method: "POST", body: { tmdbId, apply } });
  const { steps } = await post(false);
  if (!steps.length) return;
  const ok = steps.filter((x) => !x.problem), file = (p) => p.split("/").pop(), nl = String.fromCharCode(10); // server paths are POSIX
  if (!ok.length) { alert(steps[0].problem === "read-only" ? "These files were NOT renamed: the folder they are in is read-only for this server (for Docker, the media volume is mounted :ro). Make that volume read-write if you want renaming." : "Could not rename: " + steps[0].problem); return; }
  const list = ok.slice(0, 8).map((x) => `${file(x.from)}  ->  ${file(x.to)}`).join(nl) + (ok.length > 8 ? `${nl}and ${ok.length - 8} more` : "");
  if (!confirm(`Rename ${ok.length} file${ok.length === 1 ? "" : "s"} on disk to match? Subtitles next to them are renamed too.${nl}${nl}${list}`)) return;
  const r = await post(true);
  toast(`Renamed ${r.renamed}` + (r.skipped.length ? `, skipped ${r.skipped.length}` : ""));
}

// Edit mode: search TMDB and pick the right entry for a movie or a whole show. The choice is remembered across rescans.
function matchPanel(mediaId, tv, title, year) {
  const box = h("div", { class: "panel", hidden: true });
  const q = h("input", { value: title, "aria-label": "Search TMDB" });
  const res = h("div", { class: "eps" });
  const search = async () => {
    res.replaceChildren(h("p", { class: "note" }, "Searching…"));
    try {
      const l = await api(`/api/tmdb/search?type=${tv ? "tv" : "movie"}&q=${encodeURIComponent(q.value)}`);
      res.replaceChildren(...(l.length ? l.map((r) => h("div", { class: "ep" }, h("span", { class: "et" }, `${r.title ?? r.name} (${(r.release_date ?? r.first_air_date ?? "").slice(0, 4) || "?"})`),
        h("span", { class: "ed" }, (r.overview || "").slice(0, 90)),
        btn("Use this", "", async () => { try { await api(`/api/media/${mediaId}/match`, { method: "PUT", body: { tmdbId: r.id } }); toast("Match saved"); await offerRename(mediaId, r.id); route(); } catch (e) { toast(e.message); } }))) : [h("p", { class: "note" }, "No results.")]));
    } catch (e) { res.replaceChildren(h("p", { class: "note" }, e.message)); }
  };
  box.append(h("h2", { class: "sec" }, "Pick the right title"), h("div", { class: "actions" }, q, btn("Search", "primary", search),
    btn("Reset to automatic", "", async () => { await api(`/api/media/${mediaId}/match`, { method: "PUT", body: { tmdbId: null } }); toast("Reset; run Refresh metadata in Settings"); route(); })), res);
  return h("section", null, btn("Wrong match?", "", () => { box.hidden = !box.hidden; }), box);
}
function backupPanel() {
  const file = h("input", { type: "file", accept: "application/json,.json", hidden: true, onchange: async () => {
    try { const r = await api("/api/backup", { method: "POST", body: JSON.parse(await file.files[0].text()) }); toast(`Restored: ${r.progress} progress, ${r.watchlist} watchlist, ${r.skipped} skipped`); route(); }
    catch (e) { toast(e.message); }
    file.value = "";
  } });
  return h("section", { class: "panel" }, secHead("Backup and cache"),
    h("p", { class: "note" }, "A backup holds preferences, watch and book progress, watchlist, markers, manual matches, library channels, profiles, live providers (without their usernames and passwords) and paired devices. Remote share passwords are not included. Keep the file private: it contains device token hashes."),
    h("div", { class: "actions" },
      btn("Download backup", "", async () => {
        const blob = new Blob([JSON.stringify(await api("/api/backup"), null, 1)], { type: "application/json" });
        const a = h("a", { href: URL.createObjectURL(blob), download: `nerdflix-backup-${new Date().toISOString().slice(0, 10)}.json` }); a.click(); URL.revokeObjectURL(a.href);
      }),
      btn("Restore backup…", "", () => file.click()),
      btn("Clear image cache", "", async () => { const r = await api("/api/cache/clear", { method: "POST" }); toast(`Cleared ${r.removed} cached files`); })), file);
}
const bandLabel = (f) => (f >= 1000 ? f / 1000 + "k" : String(f));
function equalizerPanel() {
  const st = eqState();
  let simple = { bass: 0, mid: 0, treble: 0 }, mode = "simple";
  const body = h("div", { class: "eqbody" });
  const save = () => setEq(st);
  const slider = (label, value, onv, vertical) => {
    const out = h("small", null, (value > 0 ? "+" : "") + value + " dB");
    const r = h("input", { type: "range", min: -12, max: 12, step: 0.5, value, "aria-label": label, class: vertical ? "eqv" : "", oninput: () => { out.textContent = (r.value > 0 ? "+" : "") + r.value + " dB"; onv(+r.value); } });
    return h("div", { class: "eqs" }, r, h("span", null, label), out);
  };
  const draw = () => {
    body.replaceChildren(mode === "simple"
      ? h("div", { class: "eqrow" }, ["bass", "mid", "treble"].map((k) => slider(k[0].toUpperCase() + k.slice(1), simple[k], (v) => { simple[k] = v; st.bands = simpleToBands(simple); save(); })))
      : h("div", { class: "eqrow" }, BANDS.map((f, i) => slider(bandLabel(f), st.bands[i], (v) => { st.bands[i] = v; save(); }, true))));
  };
  const preset = h("select", { "aria-label": "Preset", onchange: () => { if (preset.value) { st.bands = [...PRESETS[preset.value]]; save(); mode = "bands"; modeSel.value = "bands"; draw(); } } },
    h("option", { value: "" }, "Preset…"), Object.keys(PRESETS).map((n) => h("option", { value: n }, n)));
  const modeSel = h("select", { "aria-label": "Mode", onchange: () => { mode = modeSel.value; draw(); } }, h("option", { value: "simple" }, "Simple (3 sliders)"), h("option", { value: "bands" }, "10 bands"));
  draw();
  return h("section", { class: "panel" }, secHead("Equalizer"),
    h("p", { class: "note" }, "Shapes the sound of everything played in this browser."),
    h("div", { class: "actions" }, h("label", { class: "chk" }, h("input", { type: "checkbox", checked: st.on, onchange: (e) => { st.on = e.target.checked; save(); } }), "Equalizer on"), modeSel, preset,
      btn("Reset", "", () => { st.bands = PRESETS.Flat.slice(); simple = { bass: 0, mid: 0, treble: 0 }; save(); draw(); })), body);
}
// Tailscale: join your private tailnet from the server. Sign in with the link it shows, or paste an auth key (used once, not kept).
function tailscalePanel(st) {
  const status = h("p", { class: "note", "aria-live": "polite" });
  const key = h("input", { type: "password", placeholder: "Auth key (tskey-...), optional", autocomplete: "off", "aria-label": "Tailscale auth key" });
  const a = (u) => h("a", { href: u, target: "_blank", rel: "noopener" }, u);
  const show = () => status.replaceChildren(...({
    off: st.available ? ["Not connected."] : ["This server cannot run Tailscale (it is not installed)."],
    starting: ["Starting…"],
    login: ["Open this link to sign in: ", st.loginUrl ? a(st.loginUrl) : "waiting for the link…"],
    connected: ["Connected as ", st.name || "this server", ". Open ", st.url ? a(st.url) : "its tailnet address", " from any device signed in to your tailnet."],
  }[st.state] ?? []), st.error ? " " + st.error : "");
  show();
  let timer;
  const poll = async () => { try { st = await api("/api/tailscale"); show(); } catch { /* ignore */ } clearTimeout(timer); if (st.state === "starting" || st.state === "login") timer = setTimeout(poll, 2500); };
  if (st.state === "starting" || st.state === "login") timer = setTimeout(poll, 2500);
  const call = async (method, body) => { try { st = await api("/api/tailscale", { method, body }); show(); clearTimeout(timer); timer = setTimeout(poll, 2500); } catch (e) { toast(e.message); } };
  return h("section", { class: "panel" }, secHead("Tailscale"),
    h("p", { class: "note" }, "Private access: only devices signed in to your tailnet can reach the server, and nothing is public. Install Tailscale on your phone, sign in to the same account, then use the address shown here."),
    h("div", { class: "actions" }, btn("Connect", "primary", () => call("POST", { authKey: key.value.trim() || undefined })), key, btn("Disconnect", "", () => call("DELETE"))), status);
}
// Your own domain on Cloudflare: one step creates the tunnel and DNS record. The API token is used once and not kept.
function domainPanel(st) {
  const host = h("input", { placeholder: "media.example.com", autocomplete: "off", "aria-label": "Hostname", value: st.hostname });
  const key = h("input", { type: "password", placeholder: "Cloudflare API token", autocomplete: "off", "aria-label": "Cloudflare API token" });
  const status = h("p", { class: "note", "aria-live": "polite" });
  const show = () => status.replaceChildren(st.hostname ? h("span", null, "Live at ", h("a", { href: "https://" + st.hostname, target: "_blank", rel: "noopener" }, "https://" + st.hostname)) : "No domain set.");
  show();
  return h("section", { class: "panel" }, secHead("Your domain"),
    h("p", { class: "note" }, "Use an address you own. The domain must already be in your Cloudflare account. Create an API token at dash.cloudflare.com/profile/api-tokens with Account: Cloudflare Tunnel: Edit and Zone: DNS: Edit. It is used once to set this up and not saved."),
    h("div", { class: "actions" }, host, key,
      btn("Set up domain", "primary", async (e) => { const b = e.currentTarget; b.disabled = true; try { st = await api("/api/domain", { method: "POST", body: { hostname: host.value.trim(), apiToken: key.value.trim() } }); key.value = ""; show(); toast("Domain is live"); } catch (err) { toast(err.message); } b.disabled = false; }),
      btn("Remove", "", async () => { st = await api("/api/domain", { method: "DELETE" }); host.value = ""; show(); })), status);
}
// Remote access: run a Cloudflare tunnel from the server. Quick = a random public address; token = a tunnel made in the Cloudflare dashboard.
async function updateNote() {
  const u = await api("/api/update").catch(() => null);
  return h("p", { class: "note" }, !u ? "" : u.available ? `Update available: ${u.latest} (running ${u.current}). Unraid pulls it on its schedule, or run deploy/update.sh.` : u.error ? `Update check failed: ${u.error}` : `Version ${u.current}${u.latest ? ", up to date" : ""}.`);
}
// Remote tab: a summary of every way in and which one this page came through, then one panel per method.
async function remoteSettings() {
  const [ts, dom, dir, pan, tun] = await Promise.all([api("/api/tailscale"), api("/api/domain"), api("/api/direct").catch(() => ({})), api("/api/pangolin").catch(() => ({ url: "" })), api("/api/tunnel")]);
  return [await updateNote(), remoteSummary({ ts, dom, dir, pan, tun }), tailscalePanel(ts), domainPanel(dom), directPanel(dir), pangolinPanel(pan), remotePanel(tun)];
}
function remoteSummary({ ts, dom, dir, pan, tun }) {
  const host = (u) => { try { return new URL(u).host; } catch { return ""; } };
  const rows = [
    ["Direct access", dir.enabled ? dir.address : "", dir.enabled ? "on" : "off"],
    ["Pangolin tunnel", pan.url, pan.url ? "address saved" : "not set"],
    ["Cloudflare tunnel", tun.url || (dom.hostname ? "https://" + dom.hostname : ""), tun.running || tun.connected ? "running" : "off"],
    ["Tailscale", ts.url || "", ts.state === "connected" ? "connected" : "off"],
  ];
  const here = rows.find(([, url]) => url && host(url) === location.host);
  return h("section", { class: "panel" }, secHead("Remote access in use"),
    h("p", { class: "note" }, here ? `This page is open through ${here[0]} (${location.host}).` : `This page is open on ${location.host}, which is not one of the remote addresses (a local or direct connection).`),
    ...rows.map(([name, url, state]) => h("p", { class: "note" }, `${name}: ${state}${url ? " - " + url : ""}`)));
}
// Pangolin: the tunnel agent runs as its own container (docs/pangolin.md); here you save its public address so it shows in the summary.
function pangolinPanel(st) {
  const box = h("input", { placeholder: "https://name.tunneled.to", value: st.url, autocomplete: "off", "aria-label": "Pangolin address" });
  const key = h("input", { type: "password", placeholder: "Pangolin API key", autocomplete: "off", "aria-label": "Pangolin API key" });
  const org = h("input", { placeholder: "Organization ID", autocomplete: "off", "aria-label": "Pangolin organization ID" });
  const name = h("input", { placeholder: "Name you want, e.g. nerdflix", autocomplete: "off", "aria-label": "Pangolin name" });
  const host = h("input", { placeholder: "Own domain (optional), e.g. media.example.com", autocomplete: "off", "aria-label": "Custom domain" });
  const cfkey = h("input", { type: "password", placeholder: "Cloudflare API token (own domain; blank = the one saved for direct access)", autocomplete: "off", "aria-label": "Cloudflare API token" });
  const save = async (v) => { try { st = await api("/api/pangolin", { method: "PUT", body: { url: v } }); box.value = st.url; toast("Saved"); } catch (e) { toast(e.message); } };
  const setup = async (e) => {
    const b = e.currentTarget; b.disabled = true;
    try { const r = await api("/api/pangolin/setup", { method: "POST", body: { apiKey: key.value.trim(), orgId: org.value.trim(), name: name.value.trim(), hostname: host.value.trim(), cfToken: cfkey.value.trim() } }); key.value = ""; cfkey.value = ""; box.value = r.url; toast(r.notes.length ? r.notes.join(" ") : "Pangolin is set up. Start the connector once: docker compose --profile pangolin up -d"); }
    catch (err) { toast(err.message); }
    b.disabled = false;
  };
  return h("section", { class: "panel" }, secHead("Pangolin tunnel"),
    h("p", { class: "note" }, "Optional alternative to direct access: a Pangolin tunnel hides your home address. In Pangolin create an API key (Organization > API Keys, permissions to create sites and resources), paste it with the organization ID and a name. To use your own domain instead of a provided one, also enter the hostname and a Cloudflare API token (Zone: DNS: Edit); the app adds the DNS records Pangolin asks for and waits for it to verify (up to 3 minutes). The key is used once and not stored. Then run the connector once: docker compose --profile pangolin up -d (see docs/pangolin.md)."),
    h("div", { class: "actions" }, key, org, name, host, cfkey, btn("Set up automatically", "primary", setup)),
    h("p", { class: "note" }, "Or set it up by hand and save the address Pangolin gives the resource:"),
    h("div", { class: "actions" }, box, btn("Save", "", () => save(box.value)), btn("Clear", "", () => save(""))));
}
// Direct access: the server answers on your own domain over HTTPS, no tunnel or VPN. Needs a Cloudflare-hosted domain; the app handles DNS, the certificate and the router.
function directPanel(st) {
  if (st.unavailable) return null;
  const host = h("input", { placeholder: "media.example.com", autocomplete: "off", "aria-label": "Hostname", value: st.hostname || "" });
  const key = h("input", { type: "password", placeholder: "Cloudflare API token", autocomplete: "off", "aria-label": "Cloudflare API token" });
  const status = h("div", { "aria-live": "polite" });
  const show = () => {
    const ago = st.lastOutside ? Math.max(0, Math.round((Date.now() - st.lastOutside) / 60000)) : null;
    status.replaceChildren(!st.enabled ? h("p", { class: "note" }, "Off.") : h("div", null,
      h("p", { class: "note" }, "Address: ", h("a", { href: st.address, target: "_blank", rel: "noopener" }, st.address)),
      h("p", { class: "note" }, st.mapped ? "Router forward: " + st.map : "Automatic router forward did not work (" + String(st.map).replace(/^failed: /, "").replace(/ \(set up the router.*$/, "") + "). If you added the port forward in your router by hand, ignore this; otherwise forward the TCP port to this machine."),
      h("p", { class: "note" }, ago === null ? "Not reached from the internet yet. Open the address on a phone using mobile data to confirm." : `Reached from the internet ${ago ? ago + " min ago" : "just now"}.`)));
  };
  const call = async (method, body) => { try { st = await api("/api/direct", { method, body }); key.value = ""; show(); } catch (e) { toast(e.message); } };
  show();
  const poll = setInterval(async () => { if (!status.isConnected) return clearInterval(poll); try { st = await api("/api/direct"); show(); } catch { /* ignore */ } }, 15000);
  return h("section", { class: "panel" }, secHead("Direct access"),
    h("p", { class: "note" }, st.fromEnv ? "Set by the server's environment (DIRECT_HOSTNAME)." : "Reach this server from anywhere at your own address, with no tunnel or VPN. The domain must be in your Cloudflare account. Create an API token at dash.cloudflare.com/profile/api-tokens with Zone: DNS: Edit for that domain only. The token stays on this server and is used to keep the address current and renew the certificate."),
    st.fromEnv ? null : h("div", { class: "actions" }, host, key,
      btn("Turn on", "primary", () => call("POST", { hostname: host.value.trim(), apiToken: key.value.trim() })),
      btn("Turn off", "", () => call("DELETE"))), status);
}
function remotePanel(st) {
  const status = h("p", { class: "note", "aria-live": "polite" });
  const link = h("a", { target: "_blank", rel: "noopener" });
  const token = h("input", { type: "password", placeholder: st.hasToken ? "Token saved. Paste a new one to replace it" : "Cloudflare tunnel token", autocomplete: "off", "aria-label": "Cloudflare tunnel token" });
  const show = () => {
    link.textContent = st.url || ""; link.href = st.url || "";
    status.replaceChildren(!st.available ? "This server cannot run tunnels (cloudflared is missing)." : st.error ? st.error : st.running ? (st.mode === "quick" ? (st.url ? "Public address: " : "Starting…") : st.connected ? "Connected. Open the hostname you set in Cloudflare." : "Connecting…") : "Off.", st.url ? link : "");
  };
  show();
  const call = async (method, body) => { try { st = { ...st, ...(await api("/api/tunnel", { method, body })) }; show(); if (st.running && !(st.url || st.connected)) setTimeout(poll, 2000); } catch (e) { toast(e.message); } };
  const poll = async () => { try { st = { ...st, ...(await api("/api/tunnel")) }; show(); if (st.running && !(st.url || st.connected)) setTimeout(poll, 2000); } catch { /* ignore */ } };
  if (st.running && !(st.url || st.connected)) setTimeout(poll, 2000);
  return h("section", { class: "panel" }, secHead("Remote access"),
    h("p", { class: "note" }, "Reach this server from anywhere through Cloudflare. Everything still needs a token or a paired device, so only share the address with people you trust. For private access without a public address, use Tailscale instead (see the README)."),
    h("div", { class: "actions" }, btn("Start quick tunnel", "primary", () => call("POST", { mode: "quick" })), btn("Stop", "", () => call("DELETE"))),
    h("p", { class: "note" }, "Own domain? Make a tunnel in the Cloudflare dashboard (Zero Trust, Networks, Tunnels), point its hostname at http://localhost:8080 and paste the token."),
    h("div", { class: "actions" }, token, btn("Start with token", "", () => call("POST", { mode: "token", token: token.value.trim() || undefined })),
      st.hasToken ? btn("Forget token", "", async () => { await api("/api/tunnel/token", { method: "DELETE" }); st.hasToken = false; toast("Token removed"); }) : null), status);
}
// Keys the server needs for online lookups. Stored on the server, never shown again; TMDB_API_KEY in the environment takes priority.
function keysPanel(state) {
  const status = h("p", { class: "note" });
  const key = h("input", { type: "password", placeholder: "TMDB API key or read token", autocomplete: "off", "aria-label": "TMDB key" });
  const show = () => { status.textContent = state.tmdb === "env" ? "Set by the server's TMDB_API_KEY setting." : state.tmdb ? "Saved. Posters and details come from TMDB." : "No key. Without one, titles have no posters or synopsis."; };
  show();
  const set = async (v) => { try { state = await api("/api/keys", { method: "PUT", body: { tmdbKey: v } }); key.value = ""; show(); toast("Saved"); } catch (e) { toast(e.message); } };
  return h("section", { class: "panel" }, secHead("API keys"),
    h("p", { class: "note" }, "Movie and show posters and details come from TMDB. Get a free key at themoviedb.org/settings/api, paste it here, then run Refresh metadata."),
    h("div", { class: "actions" }, key, btn("Save", "primary", () => set(key.value)), btn("Remove", "", () => set(null))), status);
}
// NextDNS profile the TV browser checks every site against (nothing is relayed through this server).
function dnsPanel(state) {
  const status = h("p", { class: "note" });
  const box = h("input", { placeholder: "NextDNS id (6 characters)", value: state.id, autocomplete: "off", "aria-label": "NextDNS id" });
  const show = () => { status.textContent = state.id ? "The TV browser blocks what this NextDNS profile blocks." : "Not set. The TV browser only uses its built-in ad list."; };
  show();
  const set = async (v) => { try { state = await api("/api/dns", { method: "PUT", body: { id: v } }); box.value = state.id; show(); toast("Saved"); } catch (e) { toast(e.message); } };
  return h("section", { class: "panel" }, secHead("Ad blocking (NextDNS)"),
    h("p", { class: "note" }, "Make a free profile at nextdns.io, paste the 6-character id from its Setup page. The TV browser asks NextDNS about each site and skips the blocked ones. Only the browser is filtered, and no traffic goes through this server."),
    h("div", { class: "actions" }, box, btn("Save", "primary", () => set(box.value)), btn("Remove", "", () => set(""))), status);
}
function scrobblePanel(state) {
  let on = state.listenbrainz;
  const status = h("p", { class: "note" });
  const token = h("input", { type: "password", placeholder: "ListenBrainz user token", autocomplete: "off", "aria-label": "ListenBrainz token" });
  const show = () => { status.textContent = on ? "Connected. Finished tracks are sent to ListenBrainz." : "Not connected."; };
  show();
  return h("section", { class: "panel" }, secHead("Scrobbling"),
    h("p", { class: "note" }, "Send what you listen to to ListenBrainz. Paste your user token from listenbrainz.org/settings. It is stored on the server and never shown again."),
    h("div", { class: "actions" }, token,
      btn("Connect", "primary", async () => { try { on = (await api("/api/scrobble", { method: "PUT", body: { listenbrainzToken: token.value.trim() } })).listenbrainz; token.value = ""; show(); } catch (e) { toast(e.message); } }),
      btn("Disconnect", "", async () => { on = (await api("/api/scrobble", { method: "PUT", body: { listenbrainzToken: null } })).listenbrainz; show(); })), status);
}
function levelingPanel(admin) {
  const out = h("p", { class: "note" });
  const measure = btn("Measure loudness of music without tags", "", async (e) => {
    const b = e.currentTarget; b.disabled = true;
    try { let r; do { r = await api("/api/library/loudness", { method: "POST" }); out.textContent = r.remaining + " tracks left to measure…"; } while (r.measured && r.remaining); out.textContent = r.remaining ? "Stopped; " + r.remaining + " tracks could not be measured yet." : "Done."; }
    catch (err) { out.textContent = err.message; }
    b.disabled = false;
  });
  return h("section", { class: "panel" }, secHead("Volume leveling"),
    h("p", { class: "note" }, "Plays quiet and loud tracks at a similar volume. Uses ReplayGain tags when the file has them, otherwise a measurement made by the server."),
    h("label", { class: "chk" }, h("input", { type: "checkbox", checked: levelingOn(), onchange: (e) => setLeveling(e.target.checked) }), "Level volume (this device)"),
    admin ? h("div", { class: "actions" }, measure) : null, out);
}
const ISSUE_TEXT = { offline: "Offline: file is gone or the share is unreachable", unreadable: "Unreadable: ffprobe could not read it", partial: "Incomplete file: it ends early (interrupted copy or upload). Replace it with a full copy", unmatched: "No metadata match" };
function issuesPanel(issues) {
  const shown = issues.slice(0, 50);
  return h("section", { class: "panel" }, secHead(`Library issues (${issues.length})`),
    issues.length ? h("div", { class: "eps" }, shown.map((i) => h("div", { class: "ep" }, h("a", { class: "et", href: `#/title/${i.id}`, title: "Open to fix the match" }, i.title), h("span", { class: "ed", title: i.path }, ISSUE_TEXT[i.kind])))) : h("p", { class: "note" }, "No issues found."),
    issues.length > shown.length ? h("p", { class: "note" }, `Showing ${shown.length} of ${issues.length}.`) : null);
}
async function trashPanel(session) {
  const items = await session.api("/api/trash");
  const act = async (path, method, done) => {
    try { await session.action("/api/trash/" + path, { method }); toast(done); if (session.isCurrent()) route(); } catch (e) { toast(e.message); }
  };
  return h("section", { class: "panel" }, secHead(`Trash (${items.length})`),
    h("p", { class: "note" }, "Deleted titles stay on the same disk for 30 days. Delete one here to free its space now."),
    items.length ? h("div", { class: "eps" }, items.map((t) => h("div", { class: "ep" }, h("span", { class: "et" }, t.title),
      h("span", { class: "ed" }, `${fmtBytes(t.size)} · until ${new Date(t.expires).toLocaleDateString()}`),
      btn("Restore", "pill", () => act(t.id + "/restore", "POST", "Restored")),
      btn("Delete now", "pill", () => confirm(`Delete “${t.title}” from disk now? This cannot be undone.`) && act(t.id, "DELETE", "Deleted"))))) : null);
}
// Finds duplicate songs on demand; read-only (it lists what to keep, it never deletes files).
function duplicatesPanel() {
  const out = h("div", null);
  const find = btn("Find duplicate songs", "", async (e) => {
    e.currentTarget.disabled = true;
    try {
      const g = await api("/api/library/duplicates");
      out.replaceChildren(g.length ? h("div", { class: "eps" }, g.map((x) => h("div", { class: "ep" }, h("span", { class: "et" }, `${x.keep.artist ?? "Unknown"} - ${x.keep.title}`),
        h("span", { class: "ed", title: x.extras.map((s) => s.path).join("\n") }, `keep best quality, ${x.extras.length} extra cop${x.extras.length > 1 ? "ies" : "y"}`)))) : h("p", { class: "note" }, "No duplicates found."));
    } catch (err) { out.replaceChildren(h("p", { class: "note" }, err.message)); }
    e.currentTarget.disabled = false;
  });
  return h("section", { class: "panel" }, secHead("Duplicate songs"), h("p", { class: "note" }, "Same artist, title and length. Files are never deleted from here."), find, out);
}
const LANGS = { en: "English", es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese", ja: "Japanese", ko: "Korean", zh: "Chinese", ru: "Russian", ar: "Arabic", hi: "Hindi" };
// A <select> whose value is set after its options exist, saving to /api/settings on change.
function devProfile(d, profiles) {
  const el = h("select", { "aria-label": `Profile for ${d.name}`, onchange: async () => { try { await api("/api/devices/" + d.id, { method: "PUT", body: { profileId: Number(el.value) } }); toast("Saved"); } catch (e) { toast(e.message); } } },
    profiles.map((p) => h("option", { value: p.id }, p.name)));
  el.value = d.profile_id;
  return el;
}
// A shared TV switches between every profile without pairing each one.
function devShared(d) {
  const box = h("input", { type: "checkbox", checked: !!d.shared, onchange: async () => {
    const ask = box.checked
      ? `Let “${d.name}” open every profile? Anyone using it can then open any profile that has no PIN, except from a Kids profile.`
      : `Stop sharing “${d.name}”? Profiles opened on it by switching will be signed out.`;
    if (!confirm(ask)) { box.checked = !box.checked; return; }
    try { await api("/api/devices/" + d.id, { method: "PUT", body: { shared: box.checked } }); toast("Saved"); } catch (e) { toast(e.message); }
    route();
  } });
  return h("label", null, box, " Shared TV");
}
function prefSelect(prefs, key, options) {
  const el = h("select", { "aria-label": key, onchange: async () => { prefs[key] = el.value; try { await api("/api/settings", { method: "PUT", body: { [key]: el.value } }); toast("Saved"); } catch (e) { toast(e.message); } } },
    Object.entries(options).map(([v, label]) => h("option", { value: v }, label)));
  el.value = prefs[key];
  return el;
}
function languagePanel(prefs) {
  const row = (title, note, ...ctl) => h("div", { class: "setrow" }, h("div", null, h("strong", null, title), h("p", { class: "note" }, note)), h("div", { class: "actions" }, ...ctl));
  return h("section", { class: "panel" }, secHead("Language"),
    row("Audio language", "Which audio track plays when a title has more than one. Commentary and description tracks are never picked.",
      prefSelect(prefs, "audioMode", { default: "File default", language: "Prefer a language", original: "Original language" }), prefSelect(prefs, "audioLang", LANGS)),
    row("Subtitles", "Off, only when the audio is not in your language, always, or learn from what you pick in the player.",
      prefSelect(prefs, "subMode", { off: "Off", foreign: "Only when audio is foreign", always: "Always", learn: "Learn from what I pick" }), prefSelect(prefs, "subLang", LANGS)));
}


const RATINGS = ["G", "TV-Y", "TV-Y7", "PG", "TV-PG", "PG-13", "TV-14", "R", "TV-MA", "NC-17"];
const TYPE_NAMES = { movies: "Movies", shows: "Shows", music: "Music" };
// Profiles tab (admin): list, add, delete. Kids profiles are read-only and see only titles up to the chosen rating.
// Row of round pictures to choose from; `current` is the chosen key (null = default), `onpick(key)` gets the new one.
function avatarPicker(current, onpick) {
  return h("div", { class: "apick", role: "radiogroup", "aria-label": "Profile picture" }, [null, ...AVATARS].map((k) =>
    h("button", { type: "button", class: "apbtn" + (k === current ? " on" : ""), role: "radio", "aria-checked": String(k === current), title: k ?? "Automatic", "aria-label": k ?? "Automatic", onclick: () => onpick(k) },
      k ? avatarEl({ id: 0, avatar: k }) : h("span", { class: "avatar auto" }, "Auto"))));
}

// Open invite links (the codes themselves are never shown again). Revoking one also signs out the devices that joined with it.
function invitesList() {
  const box = h("div", { class: "eps" });
  api("/api/invites").then((l) => box.replaceChildren(...l.map((i) => h("div", { class: "ep" }, h("span", { class: "et" }, `Invite for ${i.profile}`),
    h("span", { class: "ed" }, `${i.uses}/${i.maxUses} used · ${i.expires > Date.now() ? "expires " + new Date(i.expires).toLocaleString() : "expired"}`),
    btn("Revoke", "pill", async () => { if (confirm("Revoke this invite and sign out the devices that joined with it?")) { await api("/api/invites/" + i.id, { method: "DELETE" }); route(); } }))))).catch(() => {});
  return box;
}
function profilesPanel(profiles) {
  const name = h("input", { placeholder: "Name", maxLength: 40, "aria-label": "Profile name" });
  const kids = h("input", { type: "checkbox", checked: true, "aria-label": "Kids profile" });
  const rating = h("select", { "aria-label": "Highest rating" }, h("option", { value: "" }, "Any rating"), RATINGS.map((r) => h("option", { value: r }, r)));
  rating.value = "PG";
  const types = Object.entries(TYPE_NAMES).map(([k, l]) => ({ k, box: h("input", { type: "checkbox", checked: true, "aria-label": l }), l }));
  let newAvatar = null;
  const newPick = h("div", null);
  const drawNewPick = () => newPick.replaceChildren(avatarPicker(newAvatar, (k) => { newAvatar = k; drawNewPick(); }));
  drawNewPick();
  const add = async () => {
    try {
      await api("/api/profiles", { method: "POST", body: { name: name.value, avatar: newAvatar, kids: kids.checked, maxRating: rating.value || null, types: types.every((t) => t.box.checked) ? null : types.filter((t) => t.box.checked).map((t) => t.k) } });
      toast("Profile added"); await profileSwitcher({ kind: "admin" }); route();
    } catch (e) { toast(e.message); }
  };
  return h("section", { class: "panel" }, secHead("Profiles"),
    h("p", { class: "note" }, "Each profile has its own history and watchlist. A kids profile is read-only and only sees titles up to its rating limit; unrated titles are hidden."),
    invitesList(),
    h("p", { class: "note" }, h("a", { href: "#/activity" }, "See who is watching and recent activity")),
    h("div", { class: "eps" }, profiles.map((p) => h("div", { class: "ep" }, avatarEl(p), h("span", { class: "et" }, p.name),
      btn("Picture", "pill", (e) => { const row = e.currentTarget.closest(".ep"), open = row.nextElementSibling?.classList.contains("apickrow");
        if (open) return row.nextElementSibling.remove();
        row.after(h("div", { class: "apickrow" }, avatarPicker(p.avatar, async (k) => { await api("/api/profiles/" + p.id, { method: "PUT", body: { avatar: k } }); await profileSwitcher({ kind: "admin" }); route(); }))); }),
      h("span", { class: "ed" }, p.id === 1 ? "Admin" : [p.kids ? "Kids" : "Full", p.canCopy && !p.kids && "can save copies", p.maxRating && `up to ${p.maxRating}`, p.maxStreams && `${p.maxStreams} at once`, p.maxHeight && `max ${p.maxHeight}p`, p.hoursFrom != null && `${p.hoursFrom}:00-${p.hoursTo}:00`, p.screenTime && `${p.screenTime.leftMinutes} of ${p.screenTime.limitMinutes} min left today`, p.types && p.types.map((t) => TYPE_NAMES[t]).join(", "), p.libraryIds && `${p.libraryIds.length} ${p.libraryIds.length === 1 ? "library" : "libraries"} only`].filter(Boolean).join(" · ")),
      p.id === 1 ? null : btn("Limits", "pill", async () => {
        const ask = (q, cur) => { const v = prompt(q, cur ?? ""); return v === null ? undefined : v.trim() === "" ? null : Number(v); };
        const streams = ask(`${p.name}: most devices playing at once (empty = no limit)`, p.maxStreams); if (streams === undefined) return;
        const height = ask("Highest video quality in pixels of height, e.g. 720 (empty = no limit)", p.maxHeight); if (height === undefined) return;
        const from = ask("Allowed from hour, 0-23 (empty = any time)", p.hoursFrom); if (from === undefined) return;
        const to = from === null ? null : ask("Allowed until hour, 0-23 (22 to 6 runs overnight)", p.hoursTo); if (to === undefined) return;
        const daily = ask("Minutes of video and live TV per day (empty = no limit)", p.dailyMinutes); if (daily === undefined) return;
        try { await api("/api/profiles/" + p.id, { method: "PUT", body: { maxStreams: streams, maxHeight: height, hoursFrom: from, hoursTo: to, dailyMinutes: daily, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } }); toast("Limits saved"); route(); } catch (e) { toast(e.message); } }),
      p.screenTime && btn("+30 min today", "pill", async () => { try { await api("/api/profiles/" + p.id, { method: "PUT", body: { extraMinutes: 30 } }); toast(`${p.name} can watch 30 minutes more today`); route(); } catch (e) { toast(e.message); } }),
      p.id === 1 ? null : btn("Libraries", "pill", async (e) => {
        const row = e.currentTarget.closest(".ep"), open = row.nextElementSibling?.classList.contains("libraryrow");
        if (open) return row.nextElementSibling.remove();
        const libraries = await api("/api/libraries").catch((x) => { toast(x.message); return []; });
        const boxes = libraries.map((l) => ({ id: l.id, box: h("input", { type: "checkbox", checked: !p.libraryIds || p.libraryIds.includes(l.id) }), name: l.name }));
        const save = async (libraryIds) => { try { await api("/api/profiles/" + p.id, { method: "PUT", body: { libraryIds } }); toast("Saved"); route(); } catch (x) { toast(x.message); } };
        row.after(h("div", { class: "libraryrow actions" }, h("span", { class: "note" }, `${p.name} can see:`),
          boxes.map((l) => h("label", null, l.box, " " + l.name)),
          btn("Save", "primary", () => save(boxes.filter((l) => l.box.checked).map((l) => l.id))),
          btn("All, also new ones", "", () => save(null)))); }),
      p.id === 1 || p.kids ? null : btn(p.canCopy ? "Stop copying" : "Allow copying", "pill", async () => {
        if (!p.canCopy && !confirm(`Let ${p.name} save copies of your films and episodes on their own Nerdflix server? Finished copies stay there, even if you stop this later.`)) return;
        try { await api("/api/profiles/" + p.id, { method: "PUT", body: { canCopy: !p.canCopy } }); toast("Saved"); route(); } catch (e) { toast(e.message); } }),
      p.id === 1 ? null : btn("Invite", "pill", async () => {
        const hrs = Number(prompt(`Invite link for ${p.name}. Valid for how many hours?`, "72"));
        if (!hrs) return;
        try { const i = await api("/api/invites", { method: "POST", body: { profileId: p.id, label: p.name, hours: hrs } }); prompt("Send this link. It works once and is shown only now.", `${location.origin}/#/join/${i.code}`); route(); } catch (e) { toast(e.message); } }),
      p.id === 1 ? null : btn(p.locked ? "Remove PIN" : "Set PIN", "pill", async () => {
        const pin = p.locked ? null : prompt(`PIN for ${p.name} (4 to 8 digits). A TV with this profile saved asks for it before switching to it.`);
        if (!p.locked && pin == null) return;
        try { await api(`/api/profiles/${p.id}/pin`, { method: "PUT", body: { pin } }); toast(p.locked ? "PIN removed" : "PIN saved"); route(); } catch (e) { toast(e.message); } }),
      p.id === 1 ? null : btn("Delete", "", async () => { if (confirm(`Delete profile “${p.name}”? Its history and watchlist go with it, and its devices are signed out.`)) { await api("/api/profiles/" + p.id, { method: "DELETE" }); if (getProfile() === String(p.id)) setProfile(null); await profileSwitcher({ kind: "admin" }); route(); } })))),
    newPick, h("div", { class: "actions" }, name, h("label", null, kids, " Kids"), rating, types.map((t) => h("label", null, t.box, " " + t.l)), btn("Add profile", "primary", add)));
}


// Optional PIN that guards switching back to the admin profile in this browser.
function pinPanel(set) {
  const ask = async (msg) => { const pin = prompt(msg); if (pin == null) return; try { await api("/api/pin", { method: "PUT", body: { pin } }); toast("PIN saved"); route(); } catch (e) { toast(e.message); } };
  return h("section", { class: "panel" }, secHead("Admin PIN"),
    h("p", { class: "note" }, "When set, switching from a kids profile back to Admin in this browser asks for the PIN (4 to 8 digits). It is a lock for a shared browser; for real isolation pair the kids' devices to a kids profile."),
    h("div", { class: "actions" }, btn(set ? "Change PIN" : "Set PIN", "", () => ask("New PIN (4 to 8 digits)")),
      set ? btn("Remove PIN", "", async () => { await api("/api/pin", { method: "PUT", body: { pin: null } }); toast("PIN removed"); route(); }) : null));
}

// Channel manager (admin): rename, renumber, hide, delete, add by genre or show, regenerate defaults.
async function channelsPanel() {
  const [chs, facets, shows] = await Promise.all([api("/api/tv/channels"), api("/api/movies/facets"), api("/api/shows")]);
  const save = async (c, patch) => { try { await api("/api/tv/channels/" + c.id, { method: "PUT", body: patch }); toast("Saved"); } catch (e) { toast(e.message); } };
  const label = (s) => ({ movies: "All movies", shows: "All shows", genre: "Genre: " + s.value, show: "Show: " + (shows.find((x) => x.key === s.value)?.title ?? s.value) })[s.type];
  const name = h("input", { placeholder: "Channel name", maxLength: 60, "aria-label": "New channel name" });
  const type = h("select", { "aria-label": "Channel source" }, [["movies", "All movies"], ["shows", "All shows"], ["genre", "A genre"], ["show", "One show"]].map(([v, l]) => h("option", { value: v }, l)));
  const value = h("select", { "aria-label": "Genre or show" });
  const fillValue = () => { const g = type.value === "genre"; value.hidden = !(g || type.value === "show"); value.replaceChildren(...(g ? facets.genres.map((x) => h("option", { value: x }, x)) : shows.map((s) => h("option", { value: s.key }, s.title)))); };
  type.onchange = fillValue; fillValue();
  return h("section", { class: "panel" }, secHead("TV channels"),
    h("p", { class: "note" }, "Channels play your library on a schedule that is the same on every device. Defaults are made from genres and shows; add your own here."),
    h("div", { class: "eps" }, chs.map((c) => {
      const num = h("input", { type: "number", min: 1, value: c.number, class: "narrow", "aria-label": "Number", onchange: () => save(c, { number: Number(num.value) }) });
      const nm = h("input", { value: c.name, maxLength: 60, "aria-label": "Name", onchange: () => save(c, { name: nm.value }) });
      const hid = h("input", { type: "checkbox", checked: c.hidden, "aria-label": "Hidden", onchange: () => save(c, { hidden: hid.checked }) });
      return h("div", { class: "ep" }, num, nm, h("span", { class: "ed" }, label(c.source)), h("label", null, hid, " Hidden"),
        btn("Delete", "", async () => { await api("/api/tv/channels/" + c.id, { method: "DELETE" }); route(); }));
    })),
    h("div", { class: "actions" }, name, type, value, btn("Add channel", "primary", async () => {
      try { await api("/api/tv/channels", { method: "POST", body: { name: name.value, source: { type: type.value, ...(value.hidden ? {} : { value: value.value }) } } }); route(); } catch (e) { toast(e.message); }
    }), btn("Add default channels", "", async () => { const r = await api("/api/tv/channels/generate", { method: "POST" }); toast(`${r.created} added`); route(); })));
}

// Sharing apps (admin): a member's desktop app dials out to this server and shares their HDHomeRun, converted on their PC. The key is shown once.
async function sharingAppsPanel() {
  const list = await api("/api/agents");
  const name = h("input", { placeholder: "Member's name, e.g. Maria", maxLength: 60, "aria-label": "Member name" });
  const approveCode = h("input", { placeholder: "Six digits", inputMode: "numeric", maxLength: 7, "aria-label": "Code shown on the PC" });
  const create = btn("Create sharing key", "primary", async () => {
    try {
      const a = await api("/api/agents", { method: "POST", body: { name: name.value } });
      prompt("Give this key to the member (Share my TV tuner in the desktop app). It is shown only now.", a.token);
      route();
    } catch (e) { toast(e.message); }
  });
  return h("section", { class: "panel" }, secHead("Sharing apps"),
    h("p", { class: "note" }, "A member runs the desktop app on their network and shares their HDHomeRun and folders with this server. The app connects out to here, so they need no VPN or router changes, and it converts the video on their PC to save upload bandwidth. Once it shows Online, press Add their tuner."),
    list.length ? h("div", { class: "eps" }, list.map((a) => h("div", { class: "ep" }, h("span", { class: "et" }, a.name), h("span", { class: "ed" }, a.online ? "Online" : "Offline"),
      btn("Add their tuner", "", async () => { toast("Reading their tuner…"); try { const r = await api(`/api/agents/${a.id}/hdhomerun`, { method: "POST", body: {} }); toast(`${r.channels} channels added`); route(); } catch (e) { toast(e.message); } }),
      btn("Add their folders", "", async () => {
        try {
          const { folders } = await api(`/api/agents/${a.id}/folders`);
          if (!folders.length) return toast("They have not shared any folders yet");
          if (!confirm(`Add as libraries (read-only): ${folders.join(", ")}?`)) return;
          let n = 0; for (const folder of folders) { try { await api(`/api/agents/${a.id}/folders`, { method: "POST", body: { folder } }); n++; } catch (e) { toast(`${folder}: ${e.message}`); } }
          if (n) { toast(`${n} folder${n === 1 ? "" : "s"} added. Scanning…`); route(); }
        } catch (e) { toast(e.message); }
      }),
      btn("Remove", "", async () => { if (confirm(`Remove “${a.name}” and the channels from their tuner?`)) { await api("/api/agents/" + a.id, { method: "DELETE" }); route(); } })))) : h("p", { class: "note" }, "No sharing apps yet."),
    h("div", { class: "actions" }, name, create),
    window.NerdflixShare ? h("div", { class: "actions" }, btn("Share this PC's folders", "primary", async () => {
      try {
        const a = await api("/api/agents", { method: "POST", body: { name: "This PC" } });
        window.NerdflixShare.give(a.token);
      } catch (e) { toast(e.message); }
    })) : "",
    h("p", { class: "note" }, "Or approve a PC that is asking to share: type the six digits it shows."),
    h("div", { class: "actions" }, approveCode, btn("Approve", "primary", async () => {
      try { const r = await api("/api/agents/pair/approve", { method: "POST", body: { code: approveCode.value.replace(/\D/g, "") } }); toast(`${r.name} approved`); route(); } catch (e) { toast(e.message); }
    })),
    list.length ? h("div", { class: "actions" }, btn("Rotate relay key", "", async () => {
      if (!confirm("Issue a new relay key? Shared tuners and folders are re-pointed and remounted; nothing else changes.")) return;
      try { await api("/api/agents/rotate-key", { method: "POST", body: {} }); toast("Relay key rotated"); } catch (e) { toast(e.message); }
    })) : "");
}

// Live TV sources (admin): HDHomeRun tuner, Xtream Codes login or an M3U list. Passwords are write-only; the server never sends them back.
async function liveSourcesPanel(admin) {
  const srcs = await api("/api/live/sources");
  const type = h("select", { "aria-label": "Source type" }, [["hdhomerun", "HDHomeRun tuner"], ["xtream", "IPTV (Xtream Codes)"], ["m3u", "M3U list"]].map(([v, l]) => h("option", { value: v }, l)));
  const name = h("input", { placeholder: "Name", maxLength: 60, "aria-label": "Source name" });
  const url = h("input", { placeholder: "Address", "aria-label": "Address", autocomplete: "off" });
  const user = h("input", { placeholder: "Username", "aria-label": "Username", autocomplete: "off" });
  const pass = h("input", { type: "password", placeholder: "Password", "aria-label": "Password", autocomplete: "new-password" });
  const epg = h("input", { placeholder: "Guide (XMLTV) address, optional", "aria-label": "Guide address", autocomplete: "off" });
  const paste = h("textarea", { placeholder: "…or paste the M3U list here", rows: 3, "aria-label": "M3U list text" });
  const vpn = h("input", { type: "checkbox" });
  const publicStreams = h("input", { type: "checkbox" });
  const publicOption = h("label", null, publicStreams, " Public unauthenticated streams");
  vpn.onchange = () => { if (vpn.checked) publicStreams.checked = false; publicStreams.disabled = vpn.checked; };
  const sync = () => {
    const t = type.value;
    publicOption.hidden = t !== "m3u";
    url.placeholder = t === "hdhomerun" ? "Tuner IP, e.g. 192.168.1.50" : t === "xtream" ? "Server, e.g. http://host:8080" : "List address (http…)";
    for (const e of [user, pass]) e.hidden = t !== "xtream";
    for (const e of [epg, paste]) e.hidden = t !== "m3u";
  };
  type.onchange = sync; sync();
  const report = (r) => toast(`${r.channels} channels${r.guide != null ? `, ${r.guide} guide entries` : ""}${r.guideError ? `, guide failed: ${r.guideError}` : ""}`);
  const refresh = async (id) => { try { report(await api(`/api/live/sources/${id}/refresh`, { method: "POST" })); } catch (e) { toast(e.message); } route(); };
  const find = btn("Find tuners", "", async () => {
    toast("Searching the network…");
    try { const found = await api("/api/live/discover", { method: "POST" }); if (!found.length) return toast("No HDHomeRun found. Enter its IP address instead."); type.value = "hdhomerun"; sync(); name.value = found[0].name; url.value = found[0].baseUrl; toast(`Found ${found[0].name}`); }
    catch (e) { toast(e.message); }
  });
  const add = btn("Add source", "primary", async () => {
    try {
      const body = { type: type.value, name: name.value, url: url.value || undefined, username: user.value || undefined, password: pass.value || undefined, epgUrl: epg.value || undefined, content: paste.value || undefined, vpn: vpn.checked, publicStreams: type.value === "m3u" && publicStreams.checked };
      const s = await api("/api/live/sources", { method: "POST", body });
      pass.value = ""; paste.value = "";
      await refresh(s.id);
    } catch (e) { toast(e.message); }
  });
  const gone = (await api("/api/live/channels")).filter((c) => c.hidden);
  const hiddenChannels = gone.length ? h("details", { class: "hidden-ch" }, h("summary", null, `${gone.length} hidden channel${gone.length === 1 ? "" : "s"}`),
    gone.map((c) => h("div", { class: "setrow" }, h("span", null, c.name), btn("Show", "pill", async () => { await api("/api/live/channels/" + c.id, { method: "PUT", body: { hidden: false } }); route(); })))) : null;
  return h("section", { class: "panel" }, secHead("Live TV sources"),
    h("p", { class: "note" }, "Bring your own provider: an HDHomeRun tuner on your network, an IPTV subscription, or an M3U list. Streams go through this server, so the provider address and password are never shown to devices. Kids profiles cannot see Live TV."),
    srcs.length ? h("div", { class: "eps" }, srcs.map((s) => h("div", { class: "ep" }, h("span", { class: "et" }, s.name), h("span", { class: "ed" }, `${s.type} · ${s.channels} channels${s.hasGuide ? " · guide" : " · no guide"}${s.refreshedAt ? " · updated " + new Date(s.refreshedAt).toLocaleString() : ""}${s.enabled ? "" : " · off"}`),
      btn("Refresh", "", () => refresh(s.id)),
      btn("Edit", "", async () => { // each prompt: Cancel keeps the current value
        const ask = (q, cur) => { const v = prompt(q, cur ?? ""); return v === null ? undefined : v.trim(); };
        const body = {}, set = (k, v) => { if (v !== undefined) body[k] = v; };
        set("name", ask("Name", s.name));
        if (!s.url.startsWith("upload://")) set("url", ask("Address (URL)", s.url));
        set("epgUrl", ask("Guide (XMLTV) URL, empty for none", s.epgUrl));
        if (s.type !== "hdhomerun") { const u = ask("Username (empty = keep, - = remove)", ""); if (u) body.username = u === "-" ? "" : u; const p = ask("Password (empty = keep, - = remove)", ""); if (p) body.password = p === "-" ? "" : p; }
        set("maxConn", ask("Max simultaneous streams (empty = server default)", s.maxConn ?? ""));
        if (!Object.keys(body).length) return;
        try { await api("/api/live/sources/" + s.id, { method: "PUT", body }); toast("Saved"); route(); } catch (e) { toast(e.message); }
      }),
      btn(s.vpn ? "Turn VPN off" : "Use VPN", "", async () => {
        try { await api("/api/live/sources/" + s.id, { method: "PUT", body: { vpn: !s.vpn } }); route(); }
        catch (e) { toast(e.message); }
      }),
      s.type === "m3u" && !s.vpn ? btn(s.publicStreams ? "Keep streams private" : "Allow offline streams", "", async () => {
        if (!s.publicStreams && !confirm("This shares unauthenticated public stream URLs with signed-in viewers.")) return;
        try { await api("/api/live/sources/" + s.id, { method: "PUT", body: { publicStreams: !s.publicStreams } }); route(); }
        catch (e) { toast(e.message); }
      }) : null,
      btn(s.enabled ? "Turn off" : "Turn on", "", async () => { await api("/api/live/sources/" + s.id, { method: "PUT", body: { enabled: !s.enabled } }); route(); }),
      btn("Delete", "", async () => { if (confirm(`Delete “${s.name}” and its channels?`)) { await api("/api/live/sources/" + s.id, { method: "DELETE" }); route(); } })))) : h("p", { class: "note" }, "No sources yet."),
    hiddenChannels,
    h("div", { class: "actions" }, type, name, url, user, pass, epg, h("label", null, vpn, " Use VPN"), publicOption), paste,
    h("div", { class: "actions" }, add, find, admin ? btn("Check live channels", "", async () => {
      try { await api("/api/live/check", { method: "POST" }); toast("Checking enabled playlist channels."); }
      catch (e) { toast(e.message); }
    }) : null));
}

// Preview strip above a guide grid: shows the programme under the pointer/focus (or the one on now), with a Watch button.
// `live(ch)` also plays that live channel muted in the box on the right (one stream at a time, released by stop()).
function guidePreview(sourceSession = null) {
  const art = h("div", { class: "pv-art" }), title = h("h2", null), meta = h("div", { class: "note" }), text = h("p", { class: "ov" }), go = h("button", { class: "btn primary", type: "button" }, "Watch live"), rec = h("span", { class: "pv-rec" });
  const padSel = h("select", null, h("option", { value: "0" }, "None"), h("option", { value: "60,300", selected: true }, "1 min before, 5 after"), h("option", { value: "300,900" }, "5 min before, 15 after"));
  const keepSel = h("select", null, h("option", { value: "" }, "All episodes"), ...[3, 5, 10].map((n) => h("option", { value: n }, "Newest " + n)));
  const delWatched = h("input", { type: "checkbox" });
  const opts = () => { const [padBefore = 0, padAfter = 0] = padSel.value.split(",").map(Number); return { padBefore, padAfter, keep: Number(keepSel.value) || undefined, deleteWatched: delWatched.checked }; };
  const video = h("video", { playsinline: true, "aria-label": "Live preview" }), who = h("span", { class: "pv-who" });
  video.muted = true;
  const snd = h("button", { class: "pv-snd", type: "button", title: "Sound", "aria-label": "Turn sound on", onclick: () => { video.muted = !video.muted; snd.textContent = video.muted ? "Sound off" : "Sound on"; snd.setAttribute("aria-label", video.muted ? "Turn sound on" : "Turn sound off"); } }, "Sound off");
  const vbox = h("div", { class: "pv-vid" }, video, who, snd);
  vbox.hidden = true;
  const el = h("section", { class: "tvprev", "aria-live": "polite" }, art, h("div", { class: "pv-in" }, title, meta, text, go, rec), vbox);
  let act = null, hls = null, stopTransport = null, owner = null, sid = null, cur = null, gen = 0;
  const release = (session, id) => id && session.api(`/api/hls/${id}`, { method: "DELETE", keepalive: true }).catch(() => {});
  const drop = () => {
    hls?.destroy(); hls = null;
    stopTransport?.(); stopTransport = null;
    video.removeAttribute("src"); video.load();
  };
  const stop = () => { gen++; cur = null; drop(); vbox.hidden = true; release(owner, sid); sid = null; owner = null; };
  go.onclick = () => { stop(); act?.(); };
  async function live(ch) {
    const session = sourceSession ?? captureSession();
    if (cur === ch.id && owner === session) return;
    const old = owner === session ? sid : null;
    if (owner !== session) release(owner, sid);
    const mine = ++gen; cur = ch.id; owner = session; sid = null;
    drop(); who.textContent = ch.name; vbox.hidden = false;
    try {
      const transport = await liveTransport();
      if (mine !== gen) { release(session, old); return; }
      const pb = await session.api(`/api/live/channels/${ch.id}/playback`, { method: "POST", body: { replace: old, transport, preview: true } });
      if (pb.mode === "hls") await loadHls();
      if (mine !== gen || !session.isCurrent()) {
        release(session, pb.sid);
        if (mine === gen) stop();
        return;
      }
      sid = pb.sid;
      if (isLiveTransport(pb)) stopTransport = attachLiveTransport(video, session.url(pb.url), stop);
      else if (pb.mode === "hls" && window.Hls?.isSupported()) { hls = new window.Hls({ enableWorker: true, maxBufferLength: 20 }); hls.on(window.Hls.Events.ERROR, (_, d) => { if (d.fatal) stop(); }); hls.loadSource(pb.url); hls.attachMedia(video); }
      else video.src = pb.url;
      video.play().catch(() => {});
    } catch { if (mine === gen) stop(); } // all tuners busy or signal down: just no preview
  }
  return { el, stop, live, show(i) {
    act = i.watch; title.textContent = i.title;
    rec.replaceChildren(...(i.record ? [
      h("label", null, "Padding ", padSel), h("label", null, "Keep ", keepSel), h("label", null, delWatched, " Delete after watching"),
      btn("Record", "", () => i.record(false, opts())), btn("Record every airing", "", () => i.record(true, opts()))] : []));
 meta.textContent = i.meta; text.textContent = (i.text || "").slice(0, 260);
    art.style.backgroundImage = i.image ? `url(${i.image})` : ""; art.classList.toggle("none", !i.image); el.classList.toggle("noart", !i.image);
  } };
}

// ---- pieces ---------------------------------------------------------------------------------
function backdrop(d, full = false) {
  const art = d.backdrop || (full && d.poster);
  const b = h("div", { class: "backdrop", style: art ? { backgroundImage: `url(${img(art, d.backdrop ? "w1280" : "w780")})` } : {} });
  // Tint the detail page with the poster's dominant colour (a soft wash plus a glow under the poster); see .detail.tinted in app.css.
  if (d.poster) tintOf(img(d.poster, "w342")).then((t) => { const p = b.parentElement; if (t && p) { p.style.setProperty("--tint", t); p.classList.add("tinted"); } });
  return b;
}
function titleFacts(item) {
  return h("div", { class: "title-facts" },
    [item.year, fmtDur(item.duration), item.genres?.[0]].filter(Boolean).map(value => h("span", null, value)),
    item.certification ? h("span", { class: "title-cert" }, item.certification) : null);
}

function heroBlock(item, session) {
  const art = item.backdrop || item.poster;
  return h("section", { class: "hero spotlight" },
    h("div", { class: "hero-bg", style: art ? { backgroundImage: `url(${img(art, item.backdrop ? "w1280" : "w780")})` } : {} }),
    h("div", { class: "hero-in" }, h("h1", null, item.title), titleFacts(item),
      item.overview ? h("p", { class: "ov" }, item.overview) : null,
      h("div", { class: "actions title-actions" }, playButtons(item, undefined, session).firstElementChild,
        h("a", { class: "btn", href: "#/title/" + item.id }, icon("info", 18), "Details"))));
}

function continueCard(item, session) {
  const action = item.presentation?.action;
  const progress = item.progress;
  const duration = progress?.duration || item.duration;
  const resumable = action ? action === "resume" : progress?.resumable && !progress.watched;
  const remaining = item.presentation?.remainingMinutes ??
    (resumable && duration > progress?.pos ? Math.ceil((duration - progress.pos) / 60) : null);
  const percent = item.presentation?.progressPercent ??
    (resumable && duration > 0 ? Math.min(99, Math.max(1, (progress.pos / duration) * 100)) : null);
  const art = item.backdrop || item.poster;
  const facts = [item.type === "episode" && epLabel(item), remaining != null ? `${remaining} min left` :
    action === "next" || item.nextUp ? "Up next" : null].filter(Boolean);
  return h("a", { class: "card", href: "#/title/" + item.id, onclick: event => {
    if (action === "details" || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (session.isCurrent()) play(item, { session, fresh: action ? action !== "resume" : false });
  } }, h("div", { class: "poster", style: art ? { backgroundImage: `url(${img(art, item.backdrop ? "w780" : "w342")})` } : {} },
    !art ? h("span", { class: "ph" }, item.title) : null,
    Number.isFinite(percent) ? h("div", { class: "bar" }, h("i", { style: { width: percent + "%" } })) : null),
  h("div", { class: "ct" }, item.title), facts.length ? h("div", { class: "cs" }, facts.join(" · ")) : null);
}

function titleMenu(actions) {
  const trigger = h("summary", { class: "btn", "aria-label": "More actions" }, icon("dots"));
  const menu = h("details", { class: "title-more" }, trigger, h("div", { class: "title-menu" }, actions));
  menu.addEventListener("keydown", event => {
    if (event.key === "Escape" && menu.open) { menu.open = false; trigger.focus(); }
  });
  return menu;
}
function episodeRow(e, all) {
  const p = e.progress;
  return h("div", { class: "ep" + (p?.watched ? " seen" : ""), onclick: () => play(e, { queue: all, index: all.indexOf(e) }), tabIndex: 0, role: "button" },
    h("span", { class: "en" }, e.episode), h("span", { class: "et" }, e.overview ? [h("b", null, e.title), h("small", null, e.overview.slice(0, 140))] : e.title),
    h("span", { class: "ed" }, fmtDur(e.duration)), p?.resumable && !p.watched ? h("span", { class: "mini-prog" }, h("i", { style: { width: (p.pos / p.duration) * 100 + "%" } })) : null,
    p?.watched ? icon("check", 16) : null);
}
function castCrew(m) {
  if (!m) return null;
  const people = (list) => h("div", { class: "row people" }, list.slice(0, 20).map((p) => h("a", { class: "person", href: "#/person/" + encodeURIComponent(p.name) + (p.id ? "?" + p.id : "") }, h("div", { class: "pphoto", style: p.photo ? { backgroundImage: `url(${img(p.photo, "w185")})` } : {} }), h("div", { class: "ct" }, p.name), h("div", { class: "cs" }, p.role))));
  return h("div", null, m.cast?.length ? h("section", null, secHead("Cast"), people(m.cast)) : null, m.crew?.length ? h("section", null, secHead("Crew"), people(m.crew)) : null);
}
function studioRow(m) {
  return m?.studios?.length ? h("section", null, secHead("Studios"), h("div", { class: "chips" }, m.studios.map((s) => h("span", { class: "chip" }, s.name)))) : null;
}
function detailsTable(d) {
  const f = d.file;
  const rows = [["Container", f.container], ["Video", [f.vcodec, f.width && `${f.width}×${f.height}`].filter(Boolean).join(" · ")], ["Audio", d.audio.map((a) => `${a.lang ?? "?"} ${a.codec ?? ""}`).join(", ")],
    ["Subtitles", d.subtitles.map((s) => s.lang ?? "?").join(", ")], ["Size", fmtBytes(f.size)], ["Language", d.language && langName(d.language)], ["Collection", d.meta?.collection], ["File", f.path]].filter((r) => r[1]);
  return h("section", null, secHead("Details"), h("table", { class: "dt" }, rows.map(([k, v]) => h("tr", null, h("th", null, k), h("td", null, v)))));
}
const tmdbNote = () => h("p", { class: "attr" }, "Movie and TV metadata and images are provided by TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB.");

// ---- router --------------------------------------------------------------------------------------
// Admins: a short "getting started" list that ticks itself off and disappears once everything is done (or dismissed).
async function setupChecklist(devices) {
  try { if (localStorage.getItem("hmp_setup_done")) return null; } catch { /* storage blocked: show it */ }
  const soft = (p) => api(p).catch(() => null);
  const [libs, invites, st] = await Promise.all([soft("/api/libraries"), soft("/api/invites"), soft("/api/storage")]);
  const steps = [
    ["Add a library", (libs?.length ?? 0) > 0, "#/settings/add-library"],
    ["Invite a family profile", (invites?.length ?? 0) > 0, "#/settings/profiles"],
    ["Pair a TV or phone", (devices?.length ?? 0) > 1, "#/settings/servers"],
    ["Set up offsite backups", /offsite/.test(st?.backup ?? ""), "#/settings/library"],
  ];
  const finished = steps.filter(([, done]) => done).length;
  if (finished === steps.length) { try { localStorage.setItem("hmp_setup_done", "1"); } catch { /* ignore */ } return null; }
  const box = h("details", { class: "setup-card" },
    h("summary", null, "Getting started", h("small", null, `${finished} of ${steps.length} complete`)),
    h("ul", { class: "setup" }, steps.map(([label, done, href]) => h("li", { class: done ? "ok" : "" },
      done ? "✓ " + label : h("a", { href }, label)))),
    btn("Dismiss", "pill", () => { try { localStorage.setItem("hmp_setup_done", "1"); } catch { /* ignore */ } box.remove(); }));
  return box;
}

// Admins only: warn once per visit when the data or media disk is nearly full (a full disk stops the server).
async function diskWarning(me) {
  if (me.kind !== "admin" || getProfile()) return;
  try {
    const s = await api("/api/storage");
    if (s.backup?.startsWith("FAILED")) toast("Last backup failed: " + s.backup.slice(7));
    for (const [name, d] of [["Data", s.data], ["Media", s.media]]) if (d && d.usedPct >= 90) toast(`${name} disk is ${d.usedPct}% full (${d.freeGb} GB free)`);
  } catch { /* older server or not allowed */ }
}

// Now-playing marker: the album row of the current track shows animated equalizer bars (frozen while paused). Media events don't bubble, so listen in capture.
let audible = false;
function syncNow() { const id = String(player.item?.id ?? ""); for (const b of document.querySelectorAll(".ep[data-tid]")) { const on = b.dataset.tid === id; b.classList.toggle("now", on); b.classList.toggle("paused", on && !audible); } }
for (const ev of ["play", "playing", "pause", "ended", "loadstart"]) document.addEventListener(ev, (e) => { audible = ev === "play" || ev === "playing" || (ev === "loadstart" && audible); syncNow(); }, true);

let routeRevision = 0;
let lastBrowseRoute = "#/";
async function route() {
  const revision = ++routeRevision;
  failedRoute = -1;
  const session = captureSession();
  if (getToken()) void loadProfileLook(session);
  leave?.(); leave = null;
  const [, name = "home", arg] = location.hash.replace(/^#/, "").split("/");
  if (name !== "title") lastBrowseRoute = location.hash || "#/";
  const fn = views[name || "home"] || views.home;
  document.body.classList.toggle("home", !name || name === "home");
  document.body.dataset.route = name || "home";
  const title = { web: "Add-ons", libraries: "My Library", tv: "Live TV", shows: "Series" }[name] || (name && name[0].toUpperCase() + name.slice(1));
  document.title = name && name !== "home" ? `${title} | Nerdflix` : "Nerdflix";
  document.body.classList.toggle("reading", name === "book"); // phones: the reader takes the whole screen
  const lastSection = lastBrowseRoute.split("/")[1] || "";
  const section = name === "title" ? lastSection : name === "show" ? "shows" : name === "web" ? "movies" :
    ["album", "podcast", "podcasts", "radio", "musicvideos", "homevideos"].includes(name) ? "music" :
    name === "live" ? "tv" : ["watchlist", "more", "device", "history", "downloads", "playlists", "books", "photos", "recordings"].includes(name) ? "libraries" :
    name === "settings" && arg === "servers" && !document.getElementById("native-server").hidden ? "settings/servers" : name === "home" ? "" : name;
  const layout = menuLayout();
  const active = layout && (name === "more" || layout.pinned.includes(name)) ? name : section;
  const visiblePins = matchMedia("(max-width:700px)").matches ? layout?.pinned.slice(0, 3) : layout?.pinned;
  const overflow = visiblePins && active && !active.startsWith("settings") && active !== "search" && !visiblePins.includes(active);
  document.querySelectorAll("#browse-shell nav a").forEach(a => {
    const current = a.hash === "#/" + (overflow ? "more" : active);
    a.classList.toggle("on", current);
    if (current) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  markDock();
  // Keep the old page (and its clicked poster) on screen for fast loads so the shared "hero" View Transition has something to morph from; slow loads get the skeleton.
  const wait = setTimeout(() => {
    if (revision === routeRevision && session.isCurrent()) view.replaceChildren(skeleton(8));
  }, 250);
  try {
    const el = await fn(arg ? decodeURIComponent(arg) : arg, session, cleanup => {
      if (revision !== routeRevision || !session.isCurrent()) {
        cleanup();
        return false;
      }
      leave = cleanup;
      return true;
    });
    clearTimeout(wait);
    if (revision !== routeRevision || !session.isCurrent()) return;
    const swap = () => {
      if (revision !== routeRevision || !session.isCurrent()) return;
      view.replaceChildren(el);
      const target = view.querySelector(".route-focus");
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "start", behavior: "instant" });
      } else window.scrollTo(0, 0);
      syncNow();
    };
    if (document.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const transition = document.startViewTransition(swap);
      // A newer navigation may skip the animation. The DOM update is still observable.
      void Promise.allSettled([transition.ready, transition.finished]);
      await transition.updateCallbackDone;
    } else swap();
  } catch (e) {
    clearTimeout(wait);
    if (revision === routeRevision && session.isCurrent() && e.message !== "Signed out") {
      if (reconnecting && e instanceof TypeError) failedRoute = revision;
      view.replaceChildren(h("div", { class: "perr static" }, h("strong", null, "Something went wrong."), h("details", null, h("summary", null, "Technical details"), h("code", null, e.message)), btn("Retry", "", route)));
    }
  }
}

// Round profile picture: the chosen drawing, default avatar, or initial.
function avatarEl(p) {
  const key = p.avatar || defaultAvatar(p.id);
  const pic = h("span", { class: "avatar" }, p.kids ? h("i", { class: "kidbadge", title: "Kids" }, "K") : null);
  if (key) pic.insertAdjacentHTML("afterbegin", AVATAR_ART[key] || ""); // static strings from avatars.js
  else pic.prepend(document.createTextNode(p.name?.trim().charAt(0).toUpperCase() || "P"));
  return pic;
}

// Admin only: "browse as" another profile. Hidden until at least one more profile exists.
async function profileSwitcher(me, accountSession = null) {
  if (accountSession) librarian = canManage(me);
  document.getElementById("profile")?.remove();
  const list = me.kind === "admin" ? await api("/api/profiles").catch(() => []) : [];
  if (me.kind === "admin" && !list.some((p) => String(p.id) === getProfile())) setProfile(null);
  const session = captureSession();
  if (!offline.currentOwner(session)) {
    await offline.confirmProfile(session, accountSession === session ? me : undefined).catch(() => {});
    offline.purgeExpired().catch(() => {});
  }
  const avatar = avatarEl;
  const choose = chooseProfile = async (p) => {
    // Leaving a restricted profile for the admin one asks for the PIN, when one is set (a lock for a shared browser, not real isolation).
    if (getProfile() && p.id === 1 && (await api("/api/pin").catch(() => ({}))).set) {
      const pin = prompt("Admin PIN");
      const ok = pin != null && await api("/api/pin/verify", { method: "POST", body: { pin } }).then(() => true, (e) => { toast(e.message); return false; });
      if (!ok) return;
    }
    setProfile(p.id === 1 ? null : String(p.id));
    const selection = captureSession();
    const next = await selection.api("/api/me").catch(() => null);
    if (!selection.isCurrent()) return;
    if (!next) { location.reload(); return; }
    await profileSwitcher(next, selection);
    if (!selection.isCurrent()) return;
    history.replaceState(null, "", "#/" + (menuLayout()?.start || ""));
    route();
  };
  const cur = list.find((p) => String(p.id) === (getProfile() ?? "1")) || list[0] || { id: 0, name: me.profileName || me.name || "Profile" };
  if (me.profile == null) me = await session.api("/api/me");
  if (!session.isCurrent()) return;
  setupConnect(session, me, player);
  await loadNavigation(session, me);
  if (!session.isCurrent()) return;
  document.getElementById("native-server").hidden = !window.__TAURI__ ||
    typeof window.NerdflixHostSettings?.open !== "function" || !await libraryLinkAllowed(session, me);
  const menu = h("div", { class: "pmenu", hidden: true },
    h("div", { class: "plinks" }, h("a", { href: "#/libraries" }, "My Library"), h("a", { href: "#/watchlist" }, "Watchlist"), h("a", { href: "#/history" }, "History"), h("a", { href: "#/more" }, "More"), canBrowse() && h("a", { href: "#/browser" }, "Browser"), h("a", { href: "#/device" }, "On this device"), me.profileKids === false && me.locked === false ? h("a", { href: "#/settings/pair-device" }, "Pair a device") : null, h("a", { href: "#/settings" }, "Settings"), list.length > 1 ? h("a", { href: "#/profiles" }, "Who's watching?") : null),
    list.length > 1 ? h("div", { class: "prow" }, list.map((p) => h("button", { class: "pitem" + (p === cur ? " on" : ""), onclick: () => choose(p) }, avatar(p), h("span", null, p.name)))) : null);
  const setMenu = open => {
    menu.hidden = !open;
    btnEl.setAttribute("aria-expanded", String(open));
  };
  const btnEl = h("button", { class: "pbtn", "aria-label": "Profile: " + cur.name,
    "aria-expanded": "false", onclick: (e) => { e.stopPropagation(); setMenu(menu.hidden); } }, avatar(cur), h("span", { class: "profile-name" }, cur.name));
  menu.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    setMenu(false);
    btnEl.focus();
  });
  document.addEventListener("click", () => setMenu(false));
  document.getElementById("profile-slot").replaceChildren(h("div", { id: "profile" }, btnEl, menu));
  void checkAlerts(session);
}

function showSignedIn(me) {
  document.getElementById("login").hidden = true;
  document.body.classList.remove("signed-out");
  if (!location.hash && menuLayout()?.start && menuLayout().start !== "home") history.replaceState(null, "", "#/" + menuLayout().start);
  route();
  diskWarning(me);
  startTray();
  welcome().then(() => askLangs(captureSession())).catch(() => {});
}

async function boot() {
  document.getElementById("browse-shell").addEventListener("click", event => {
    if (!event.target.closest('a[href="#/search"]')) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    document.body.dataset.route = "search";
    searchBox.focus();
  });
  searchBox.addEventListener("keydown", (e) => { if (e.key === "Enter") location.hash = "#/search/" + encodeURIComponent(e.target.value); });
  let searchTimer = 0; // search as you type: from two letters on, after a short pause
  searchBox.addEventListener("input", () => { clearTimeout(searchTimer); const v = searchBox.value.trim(); if (v.length >= 2) searchTimer = setTimeout(() => { location.hash = "#/search/" + encodeURIComponent(v); }, 350); });
  window.addEventListener("hashchange", route);
  if (!getToken()) { const token = await deviceToken(); if (token) setToken(token); }
  if (getToken()) {
    try {
      const session = captureSession(), me = await session.api("/api/me");
      await profileSwitcher(me, session);
      showSignedIn(me);
      return;
    } catch (e) {
      // Offer existing downloads while the same session waits to reconnect.
      waitingForSession = e instanceof TypeError && !!getToken();
      if (waitingForSession && await offline.restoreProfile()) {
        await offline.purgeExpired();
        if (offline.list().length) {
          document.getElementById("login").hidden = true; document.body.classList.remove("signed-out"); location.hash = "#/downloads"; route(); return;
        }
      }
    }
  }
  signIn();
}
boot();

// Header turns solid once the page scrolls (it floats over the hero on Home).
addEventListener("scroll", () => document.body.classList.toggle("scrolled", scrollY > 20), { passive: true });
