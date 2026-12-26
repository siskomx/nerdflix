import { bus, getToken, getProfile } from "./api.js";
import { h, btn, toast } from "./ui.js";
import { combinedView } from "./combined.js";
import librarySession from "./combined-source.js";
import { browserBatch } from "./library-engine.js";
import { savesPanel } from "./webvideo.js";

// Each origin stays signed in independently. Only a tab opened by this page
// and explicitly approved by the user can return data over its private port.
const links = new Map();
const linkChanges = new EventTarget();
let incoming, incomingCleanup, active, cancelLink, nextSource = 0;
let localSource, nextApprovalTab = 0;
let viewState = {};

// A reload ends every port. The other tabs stay open and ask to come back; only origins that were
// linked before this reload, in this tab, get an answer.
const resumeKey = "nf.links.resume";
let resumable = new Set();
try { resumable = new Set(JSON.parse(sessionStorage.getItem(resumeKey) || "[]")); sessionStorage.removeItem(resumeKey); } catch {}

// Addresses only. Connecting again still needs approval on the other server.
const knownKey = () => "nf.links.known." + (getProfile() ?? "");
function known() {
  try { return JSON.parse(localStorage.getItem(knownKey()) || "[]").filter(origin => /^https?:\/\//.test(origin)); } catch { return []; }
}
function setKnown(origins) {
  try { localStorage.setItem(knownKey(), JSON.stringify(origins.slice(0, 7))); } catch {}
}

function suspendLinks() {
  incomingCleanup?.();
  incoming?.postMessage({ disconnect: true });
  incoming = null;
  if (!links.size) return;
  resumable = new Set(links.keys());
  try { sessionStorage.setItem(resumeKey, JSON.stringify([...resumable])); } catch {}
  for (const link of [...links.values()]) link.suspend();
  active?.view.reconcile();
}

function resumeLink(e) {
  if (e.data !== "nerdflix-link-ready" || !e.source || !resumable.has(e.origin) || links.has(e.origin) || !getToken()) return;
  const channel = new MessageChannel(), tab = e.source, origin = e.origin;
  channel.port1.onmessage = ({ data }) => {
    if (data !== "approved" || !resumable.delete(origin) || links.has(origin)) return channel.port1.close();
    connectTab(tab, origin, channel.port1);
  };
  tab.postMessage("nerdflix-request-link", origin, [channel.port2]);
}
window.addEventListener("message", resumeLink);

function disconnectAll() {
  resumable.clear();
  try { sessionStorage.removeItem(resumeKey); } catch {}
  cancelLink?.();
  incomingCleanup?.();
  incomingCleanup = null;
  incoming?.postMessage({ disconnect: true });
  incoming?.close();
  incoming = null;
  for (const link of links.values()) link.remove();
  links.clear();
  active?.stop();
  localSource = null;
  viewState = {};
}
for (const event of ["tokenchange", "profilechange", "signout"]) bus.addEventListener(event, disconnectAll);
window.addEventListener("storage", e => {
  if (!e.key || ["hmp_token", "hmp_profile"].includes(e.key)) disconnectAll();
});
window.addEventListener("pagehide", suspendLinks);
for (const event of ["tokenchange", "signout"]) bus.addEventListener(event, () => {
  if (getToken()) return;
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith("nf.links.known.")) localStorage.removeItem(key);
  } catch {}
});

function localRequest(own) {
  const run = librarySession(own);
  return (cmd, signal) => {
    if (localStorage.getItem("hmp_token") !== getToken() || localStorage.getItem("hmp_profile") !== getProfile()) {
      return Promise.resolve({ error: "Sign-in changed. Reload this tab." });
    }
    return run(cmd, signal);
  };
}

function connectTab(tab, origin, port) {
  const callbacks = new Map();
  let next = 0;
  const link = {
    origin, id: origin, coreId: "browser-" + ++nextSource, session: "link-" + nextSource,
    label: new URL(origin).host, port,
    call(cmd, signal) {
      if (tab.closed) return Promise.resolve({ error: "Tab closed. Disconnect and add again." });
      if (["open", "play"].includes(cmd.op)) tab.focus();
      return new Promise(resolve => {
        const id = ++next;
        const cancel = () => {
          port.postMessage({ cancel: id });
          callbacks.get(id)?.({ error: "Unavailable" });
        };
        const timer = setTimeout(cancel, 8000);
        callbacks.set(id, result => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          callbacks.delete(id);
          resolve(result);
        });
        if (signal?.aborted) cancel();
        else {
          signal?.addEventListener("abort", cancel, { once: true });
          port.postMessage({ id, cmd });
        }
      });
    },
    // The page is going away. Leave the other tab open so that it can return.
    suspend() {
      for (const done of callbacks.values()) done({ error: "Disconnected" });
      port.postMessage({ suspend: true });
      port.close();
      links.delete(origin);
      const list = active?.sources;
      if (list?.includes(link)) list.splice(list.indexOf(link), 1);
    },
    remove() {
      if (links.get(origin) !== link) return;
      for (const done of callbacks.values()) done({ error: "Disconnected" });
      port.postMessage({ disconnect: true });
      port.close();
      tab.close();
      links.delete(origin);
      const list = active?.sources;
      if (list?.includes(link)) list.splice(list.indexOf(link), 1);
      linkChanges.dispatchEvent(new Event("change"));
    },
  };
  port.onmessage = ({ data }) => {
    if (data?.disconnect) {
      link.remove();
      active?.view.reconcile();
    } else if (data?.progress) {
      active?.view.invalidate(link);
    } else {
      callbacks.get(data?.id)?.(data.result);
    }
  };
  links.set(origin, link);
  setKnown([origin, ...known().filter(other => other !== origin)]);
  active?.sources.push(link);
  active?.view.refresh(link);
  linkChanges.dispatchEvent(new Event("change"));
}

export async function libraryLinkAllowed(session, me, pin = undefined) {
  if (!session.isCurrent() || me.profileKids !== false || me.locked !== false) return false;
  if (me.kind !== "admin") return true;
  const currentPin = pin === undefined ? await session.api("/api/pin").catch(() => null) : pin;
  return session.isCurrent() && currentPin?.set === false;
}

function nativeLibrariesButton(session) {
  if (typeof window.NerdflixLibraries?.open !== "function") return null;
  return btn("Open All libraries", "primary", async () => {
    if (!session.isCurrent()) return;
    try { await window.NerdflixLibraries.open(); }
    catch (error) { toast(error.message || "Could not open All libraries"); }
  });
}

function isLibraryWebView() {
  return !!(window.NerdflixLibraries || window.NerdflixDevice?.postMessage || window.HmpAndroid || window.__TAURI__);
}

export async function allLibraries(session, setLeave, shortcuts) {
  const me = await session.api("/api/me");
  if (!await libraryLinkAllowed(session, me)) {
    return h("section", null, h("h1", null, "My Library"), shortcuts?.());
  }
  if (!session.isCurrent()) return h("div");
  const native = nativeLibrariesButton(session);
  if (native) return h("section", { class: "panel" }, h("h1", null, "My Library"),
    h("p", { class: "note" }, "Browse the libraries from servers connected in the Nerdflix app."),
    h("div", { class: "actions" }, native, h("a", { class: "btn", href: "#/settings/servers" }, "Servers")), shortcuts?.());
  const root = h("section");
  let stopped = false;
  const saves = me.kind === "device" ? null : savesPanel(session, () => !stopped && session.isCurrent());
  const area = h("div", null, root, saves?.panel, shortcuts?.());
  let view;
  const onFocus = () => view.refreshReturned();
  const onProgress = () => { if (session.isCurrent()) view.invalidate(localSource); };
  function stop() {
    stopped = true;
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("nerdflix:progress-saved", onProgress);
    if (active?.view === view) active = null;
    view?.dispose();
    root.replaceChildren();
  }
  if (!setLeave(stop)) return root;
  localSource ??= {
    id: location.origin, coreId: "local", session: "local-" + ++nextSource, label: "Home library",
    origin: location.origin, call: localRequest(true),
  };
  const sources = [localSource, ...links.values()];
  const controls = h("div", { class: "nf-controls" }, h("a", { class: "btn", href: "#/settings/servers" }, "＋ ", isLibraryWebView() ? "Servers" : "Connect library"));
  const deviceAction = typeof window.NerdflixDeviceLauncher?.open === "function" ? () => {
    window.NerdflixDeviceLauncher.open().catch(error => toast(error.message));
  } : undefined;
  view = combinedView(root, sources, controls, { batch: browserBatch, engine: "wasm", state: viewState,
    browse: { deviceAction, resumePlayback: true, copied: () => saves?.refresh() } });
  window.addEventListener("focus", onFocus);
  window.addEventListener("nerdflix:progress-saved", onProgress);
  active = { view, sources, stop };
  return area;
}

export function manageLinkedServers(session, setLeave) {
  const native = nativeLibrariesButton(session);
  if (native) return h("section", { class: "panel" }, h("h2", { class: "sec" }, "All libraries"),
    h("p", { class: "note" }, "Choose which connected servers to browse in the Nerdflix app."), native);
  if (isLibraryWebView()) return h("section", { class: "panel" }, h("h2", { class: "sec" }, "Connect another library"),
    h("p", { class: "note" }, "Open this server in your browser to link it with other Nerdflix servers."),
    h("a", { class: "btn", href: "#/libraries" }, "Browse this library"));
  const address = h("input", { type: "text", placeholder: "http://nerdflix.local:8080", "aria-label": "Server address", autocomplete: "off", autocapitalize: "off", spellcheck: false, required: true });
  const tip = h("p", { class: "note", role: "status" });
  const form = h("form", { class: "actions" }, address, h("button", { class: "btn", type: "submit" }, "Connect library"));
  const list = h("div", { class: "eps" });
  let pending, approvalTimer;
  let stopped = false;
  function cancelPending() {
    clearInterval(approvalTimer);
    pending?.channel?.close();
    pending?.tab.close();
    pending = null;
  }
  function refresh() {
    list.replaceChildren(...[...links.values()].map(link => h("div", { class: "ep" },
      h("span", { class: "et" }, link.label),
      btn("Disconnect", "", () => { if (session.isCurrent()) link.remove(); }))),
    ...known().filter(origin => !links.has(origin)).map(origin => h("div", { class: "ep" },
      h("span", { class: "et" }, new URL(origin).host), h("span", { class: "ed" }, "Not connected"),
      btn("Reconnect", "", () => { address.value = origin; form.requestSubmit(); }),
      btn("Forget", "", () => { setKnown(known().filter(other => other !== origin)); refresh(); }))));
  }
  function ready(e) {
    if (!pending || e.source !== pending.tab || e.data !== "nerdflix-link-ready" || !session.isCurrent()) return;
    if (e.origin !== pending.origin) {
      // The typed address redirected. Follow it only to HTTPS on the same host.
      const from = new URL(pending.origin), to = new URL(e.origin);
      const problem = to.protocol !== "https:" || to.hostname !== from.hostname
        ? "That address redirects to " + e.origin + ". Enter that address if you trust it."
        : e.origin === location.origin || links.has(e.origin) ? "Already connected." : "";
      if (problem) { cancelPending(); tip.textContent = problem; return; }
      pending.origin = e.origin;
    }
    const { tab, origin } = pending;
    const channel = new MessageChannel();
    pending.channel?.close();
    pending.channel = channel.port1;
    channel.port1.onmessage = ({ data }) => {
      if (channel.port1 !== pending?.channel || !session.isCurrent()) return;
      if (data !== "approved") { cancelPending(); tip.textContent = "Connection declined."; return; }
      clearInterval(approvalTimer);
      pending = null;
      connectTab(tab, origin, channel.port1);
      address.value = "";
      tip.textContent = "Connected. Keep the library tab open.";
      window.focus();
    };
    tab.postMessage("nerdflix-request-link", origin, [channel.port2]);
  }
  window.addEventListener("message", ready);
  linkChanges.addEventListener("change", refresh);
  refresh();
  if (setLeave(() => {
    stopped = true;
    window.removeEventListener("message", ready);
    linkChanges.removeEventListener("change", refresh);
    cancelPending();
    if (cancelLink === cancelPending) cancelLink = null;
  })) cancelLink = cancelPending;
  form.onsubmit = e => {
    e.preventDefault();
    if (stopped || !session.isCurrent()) return;
    const raw = address.value.trim();
    let url;
    try { url = new URL(raw.includes("://") ? raw : "http://" + raw); } catch {}
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
      tip.textContent = "Enter only the server address and port."; return;
    }
    if (url.origin === location.origin || links.has(url.origin)) { tip.textContent = "Already connected."; return; }
    if (links.size >= 7) { tip.textContent = "Disconnect a server before adding another."; return; }
    if (pending) { tip.textContent = "Finish the request in the open tab, or close it to try again."; return; }
    const tab = window.open(url.origin + "/#/link-library", "nerdflix-library-link-" + ++nextApprovalTab);
    if (!tab) { tip.textContent = "Allow pop-ups to connect another server."; return; }
    pending = { origin: url.origin, tab };
    approvalTimer = setInterval(() => {
      if (!tab.closed) return;
      cancelPending();
      tip.textContent = "The approval tab closed. Reconnect the library to try again.";
    }, 1000);
    tip.textContent = "Sign in and approve in the new tab.";
  };
  return h("section", { class: "panel" }, h("h2", { class: "sec" }, "Connect another library"),
    h("p", { class: "note" }, "Enter the address of an existing Nerdflix server to browse its media in All libraries. Approve the connection in the new tab and keep it open. After you close the browser, reconnect from the list below."),
    form, tip, list, h("a", { class: "btn primary", href: "#/libraries" }, "All libraries"));
}

export async function approveLibrary(session, setLeave) {
  const me = await session.api("/api/me");
  if (!await libraryLinkAllowed(session, me)) {
    return h("p", { class: "note" }, "Use an unlocked adult profile to share this library.");
  }
  const opener = window.opener;
  let trusted, timers = [];
  function waitForReturn(origin) {
    box.replaceChildren(h("h1", null, "Waiting for " + origin), h("p", null, "Reconnects when that page has loaded again."));
    window.addEventListener("message", receive);
    // A browser slows chained timers in a background tab to one a minute, so set them all now.
    timers = Array.from({ length: 120 }, (_, second) => setTimeout(() => {
      if (opener.closed || !session.isCurrent() || second === 119) {
        stopWaiting();
        trusted = null;
        window.removeEventListener("message", receive);
        box.replaceChildren(h("p", null, "Disconnected. You can close this tab."));
      } else opener.postMessage("nerdflix-link-ready", origin);
    }, 500 + second * 1000));
  }
  function stopWaiting() {
    for (const timer of timers) clearTimeout(timer);
    timers = [];
  }
  const box = h("section", { class: "panel" }, h("h1", null, "Connect this library"),
    h("p", null, opener ? "Waiting for the requesting tab…" : "Open Settings → Servers & devices on your main server to connect."));
  if (!opener) return box;
  function receive(e) {
    if (e.source !== opener || !/^https?:\/\//.test(e.origin) || e.data !== "nerdflix-request-link" ||
        !e.ports[0] || !session.isCurrent() || (trusted && e.origin !== trusted)) return;
    stopWaiting();
    window.removeEventListener("message", receive);
    const port = e.ports[0];
    const finish = () => {
      box.replaceChildren(h("p", null, "You can close this tab."));
      port.postMessage("declined");
      port.close();
    };
    const approve = () => {
      if (!session.isCurrent()) return finish();
      trusted = e.origin;
      const run = localRequest();
      incoming = port;
      const requests = new Map();
      const onProgress = () => { if (session.isCurrent()) port.postMessage({ progress: true }); };
      window.addEventListener("nerdflix:progress-saved", onProgress);
      function cleanup() {
        window.removeEventListener("nerdflix:progress-saved", onProgress);
        for (const controller of requests.values()) controller.abort();
        requests.clear();
      }
      incomingCleanup = cleanup;
      const close = () => {
        cleanup();
        if (incoming === port) {
          incoming = null;
          incomingCleanup = null;
        }
        port.postMessage({ disconnect: true });
        port.close();
        box.replaceChildren(h("p", null, "Disconnected."));
      };
      port.onmessage = async ({ data }) => {
        if (data?.suspend && session.isCurrent()) {
          cleanup();
          if (incoming === port) incoming = incomingCleanup = null;
          port.close();
          return waitForReturn(e.origin);
        }
        if (data?.disconnect || !session.isCurrent()) return close();
        if (Number.isSafeInteger(data?.cancel)) {
          requests.get(data.cancel)?.abort();
          return;
        }
        if (!Number.isSafeInteger(data?.id) || !data.cmd) return;
        const controller = new AbortController();
        requests.set(data.id, controller);
        try {
          const result = await run(data.cmd, controller.signal);
          if (session.isCurrent() && !controller.signal.aborted) port.postMessage({ id: data.id, result });
        } finally { requests.delete(data.id); }
      };
      port.postMessage("approved");
      box.replaceChildren(h("h1", null, "Library connected"), h("p", null, "Keep this tab open for " + e.origin + "."),
        btn("Disconnect", "", close));
      if (!returning) opener.focus();
    };
    // Approved earlier in this tab, by this person, for this same site. Its page only reloaded.
    const returning = trusted === e.origin;
    if (returning) return approve();
    box.replaceChildren(h("h1", null, "Share this library?"), h("strong", null, e.origin),
      h("p", null, "Allow this site to browse your catalog, see your progress, open and play titles, and change your watchlist while this tab is open. If your profile may copy, it can also save copies of your files. Approve only a server you trust."),
      h("div", { class: "actions" }, btn("Allow", "primary", approve), btn("Decline", "", finish)));
  }
  window.addEventListener("message", receive);
  if (!setLeave(() => { stopWaiting(); window.removeEventListener("message", receive); })) return box;
  // No data is shared before the requester identifies its origin and the user approves.
  opener.postMessage("nerdflix-link-ready", "*");
  return box;
}
