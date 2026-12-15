// Keep credentials in the library window. External browser helpers receive only
// display names, ephemeral receiver IDs and the outcome of their own requests.
import { h, icon, toast } from "./ui.js";
import { bus } from "./api.js";

let current;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
const matches = (a, b) => a && b && a.id === b.id && a.kind === b.kind;
const time = n => Math.floor(n / 60) + ":" + String(Math.floor(n % 60)).padStart(2, "0");
const action = (label, click, primary = false) => h("button", { type: "button", class: "btn" + (primary ? " primary" : ""), onclick: click }, label);

function reset() {
  current?.cancel();
  current = null;
  document.getElementById("connect-tv").hidden = true;
}
for (const event of ["tokenchange", "profilechange", "signout"]) bus.addEventListener(event, reset);
window.addEventListener("nerdflix-connect", () => {
  if (current) current.show();
  else toast("Open an unlocked adult profile to connect.");
});

export function sendPage(session, url) {
  if (current?.session !== session) throw Error("Reopen the active profile.");
  current.show(url);
}

export function setupConnect(session, me, player) {
  reset();
  if (!session.isCurrent() || me.profileKids !== false || me.locked !== false || !me.profile) return;
  const kind = window.HmpAndroid ? "mobile" : window.NerdflixBrowser?.open ? "windows" : "web";
  const native = kind !== "web";
  const capabilities = ["play", "controls", "text", "tracks", "channel", ...(native ? ["open"] : [])];
  const storage = "nf.receiver." + me.profile;
  let options = {};
  try { options = JSON.parse(localStorage.getItem(storage)) || {}; } catch {}
  let receiving = options.enabled === true;
  const fallback = { mobile: "Android mobile", windows: "Windows", web: "Web player" }[kind];
  let name = options.name || fallback;
  let key = randomKey(), ownId, ack, timer, polling, dialog, selected;
  let lanTarget, lanPlayback;
  const valid = () => current?.session === session && session.isCurrent() && current.cancel === cancel;
  const api = (path, body) => {
    if (!valid()) throw Error("Library changed.");
    return session.action("/api/connect/" + path, body ? { method: "POST", body } : {});
  };
  function cancel() {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", wake);
    dialog?.close();
  }
  async function receive(cmd) {
    if (!valid() || !receiving) throw Error("Receiver disabled");
    if (cmd.action === "text") {
      location.hash = "#/search/" + encodeURIComponent(cmd.text);
    } else if (cmd.action === "open") {
      const url = new URL(cmd.url);
      if (!native || url.username || url.password || !["http:", "https:"].includes(url.protocol)) throw Error("Unsupported link");
      if (window.NerdflixBrowser?.open) await window.NerdflixBrowser.open(url.href);
      else location.href = "hmp-browser://open?url=" + encodeURIComponent(url.href);
    } else await player.remoteCommand(cmd, session);
  }
  function wake() {
    clearTimeout(timer);
    if (!polling && receiving && valid() && !document.hidden) void poll();
  }
  async function poll() {
    polling = true;
    const lease = key;
    let delay = 2000;
    try {
      const reply = await api("poll", { name, kind, key, capabilities, state: player.remoteState(), ack });
      if (!valid() || !receiving || lease !== key || document.hidden) return;
      ownId = reply.id;
      const cmd = reply.command;
      if (cmd && cmd.id !== ack?.id) {
        let ok = false;
        try { await receive(cmd); ok = true; }
        catch { toast("Could not carry out the remote request."); }
        if (key === lease) ack = { id: cmd.id, ok };
        delay = 100;
      }
    } catch (e) { delay = e.status === 404 ? 60000 : 6000; }
    finally {
      polling = false;
      if (valid() && receiving && !document.hidden) timer = setTimeout(wake, delay);
    }
  }

  async function devices() {
    const { devices } = await api("devices");
    if (!valid() || !Array.isArray(devices)) throw Error("Update your Nerdflix server to connect.");
    return devices.filter(d => d.id !== ownId).map(d => {
      const duplicate = devices.some(other => other.id !== d.id && other.name === d.name);
      return { ...d, name: duplicate ? d.name + " · " + d.id.slice(-4) : d.name };
    });
  }
  async function send(target, command, attempts = 24) {
    const { id } = await api("send", { target, ...command });
    for (let i = 0; i < attempts; i++) {
      await wait(500);
      const { status } = await api("status?id=" + encodeURIComponent(id));
      if (!valid()) throw Error("Library changed.");
      if (status === "accepted") return;
      if (status === "failed") throw Error("The device could not complete that action.");
      if (status !== "pending") break;
    }
    throw Error("No confirmation received. Check the device.");
  }

  function show(url) {
    if (!valid()) return;
    dialog?.close();
    const status = h("p", { class: "note", role: "status" }, "Looking for devices…");
    const list = h("div", { class: "nf-receivers" });
    const controls = h("div", { class: "nf-controls" });
    const lan = url ? null : h("details", { open: !!lanTarget }, h("summary", null, "TVs on the local network"));
    const lanStatus = h("p", { class: "note", role: "status" }, "Scan from the Nerdflix server for AirPlay and DLNA TVs on its network.");
    const lanList = h("div", { class: "nf-receivers" });
    const lanControls = h("div", { class: "nf-controls" });
    const scan = action("Scan for TVs", discover);
    if (lan) lan.append(lanStatus, scan, lanList, lanControls);
    const title = h("h2", null, url ? "Send page to TV" : "Connect to TV");
    const close = action("Close", () => modal.close());
    const localName = h("input", { value: name, maxLength: 48, "aria-label": "Device name" });
    const enabled = h("input", { type: "checkbox", checked: receiving });
    const settings = h("details", null, h("summary", null, "Receive on this device"),
      h("p", { class: "note" }, "Allow other devices on this profile to control playback and search" + (native ? " and open pages" : "") + " while Nerdflix is visible."),
      h("label", null, enabled, " Allow remote control"), h("div", { class: "nf-row" }, localName, action("Save", () => {
        name = localName.value.trim() || fallback;
        receiving = enabled.checked;
        if (!receiving) { key = randomKey(); ack = null; }
        wake();
        try {
          localStorage.setItem(storage, JSON.stringify({ enabled: receiving, name }));
          status.textContent = receiving ? "Receiving as " + name : "Remote control disabled.";
        } catch { status.textContent = "Saved for this session only."; }
      })));
    const older = h("details", null, h("summary", null, "Older paired players"));
    older.ontoggle = async () => {
      if (!older.open || older.childElementCount > 1) return;
      const legacyList = h("div", { class: "nf-receivers" });
      older.append(h("p", { class: "note" }, "Queues playback for two minutes. Older players cannot confirm delivery. Local playback continues."), legacyList);
      try {
        const paired = (await session.action("/api/devices")).filter(d => Number(d.profile_id ?? d.profileId) === me.profile && d.id !== me.id);
        for (const device of paired) legacyList.append(action(device.name, () => run(async () => {
          const { media } = player.remoteState();
          if (media?.kind !== "media") throw Error("Start a library title first.");
          await session.action("/api/handoff", { method: "POST", body: { deviceId: device.id, itemId: media.id, pos: media.start } });
        }, "Queued. Delivery cannot be confirmed.")));
        if (!paired.length) legacyList.textContent = "No other paired players.";
      } catch { legacyList.textContent = "Paired players unavailable."; }
    };
    const modal = dialog = h("dialog", { class: "nf-connect", "aria-label": title.textContent },
      h("div", { class: "nf-row" }, title, close), url ? h("p", { class: "note" }, new URL(url).hostname) : null,
      status, list, controls,
      !url && player.canCast() && action(window.NerdflixCast ? "Google Cast" : "Cast via browser", () => {
        modal.close();
        player.startCast().catch(e => toast(e.message));
      }), !url && player.canAirPlay() && action("AirPlay via Safari", () => {
        try { player.showAirPlayPicker(); modal.close(); }
        catch (e) { toast(e.message); }
      }), lan, !url && player.remoteState().media?.kind === "media" && older, settings);
    modal.addEventListener("keydown", event => event.stopPropagation());
    document.body.append(modal);
    modal.showModal();
    let busy = false, refreshTimer, signature = "", update, legacy = false;
    let lanBusy = false, lanDevices = lanTarget ? [lanTarget] : [];
    let lanLocalItem, lanLocalMedia;
    const active = () => valid() && modal.open;
    async function discover() {
      if (!active() || lanBusy) return;
      lanBusy = scan.disabled = true;
      lanStatus.textContent = "Scanning for TVs…";
      try {
        const { devices } = await api("discover", {});
        if (!active()) return;
        lanDevices = devices;
        lanTarget = devices.find(d => d.id === lanTarget?.id);
        if (lanPlayback?.id !== lanTarget?.id) lanPlayback = null;
        lanStatus.textContent = devices.length ? "Select a TV." : "No AirPlay or DLNA TVs found. Check that the TV and server share a network.";
      } catch (e) {
        if (active()) lanStatus.textContent = e.status === 404 ? "Update the server to scan for TVs." : e.message;
      } finally {
        lanBusy = scan.disabled = false;
        if (active()) renderLan();
      }
    }
    async function controlLan(command, message) {
      if (!active() || lanBusy || !lanTarget) return;
      const target = lanTarget;
      const localItem = player.item;
      const local = player.remoteState();
      lanBusy = scan.disabled = true;
      lanStatus.textContent = "Waiting for the TV…";
      try {
        const response = await api("control", { target: target.id, ...command });
        if (!response.ok) throw Error("The TV could not complete the request.");
        if (!valid()) return;
        if (command.action === "play") {
          lanPlayback = { id: target.id, title: local.title, duration: local.duration, position: command.media.start };
          if (player.item === localItem && matches(local.media, player.remoteState().media)) player.close(local.position);
        } else if (command.action === "stop") lanPlayback = null;
        else if (command.action === "seek" && lanPlayback) lanPlayback.position = command.value;
        if (active()) lanStatus.textContent = message;
      } catch (e) {
        if (!active()) return;
        lanStatus.textContent = ["airplay", "roku"].includes(target.kind)
          ? e.message + " If the TV requires AirPlay pairing, try the AirPlay picker in Safari."
          : e.message;
      } finally {
        lanBusy = scan.disabled = false;
        if (active()) renderLan();
      }
    }
    function renderLan() {
      if (!lan || lanBusy) return;
      const local = player.remoteState();
      lanLocalItem = player.item;
      lanLocalMedia = local.media;
      lanList.replaceChildren();
      lanControls.replaceChildren();
      const names = { dlna: "DLNA", airplay: "AirPlay", roku: "Roku AirPlay" };
      for (const d of lanDevices) {
        const button = action([icon("tv"), h("span", null, d.name), h("small", null, names[d.kind])], () => {
          if (lanBusy) return;
          lanTarget = d;
          lanStatus.textContent = d.name + " selected.";
          renderLan();
        });
        button.setAttribute("aria-pressed", String(d.id === lanTarget?.id));
        lanList.append(button);
      }
      if (!lanTarget) return;
      const d = lanTarget;
      const supports = key => d.capabilities.includes(key);
      const row = h("div", { class: "nf-row" });
      if (local.media?.kind === "media" && supports("play")) {
        const item = player.item;
        row.append(action("Play on " + d.name, () => {
          const now = player.remoteState();
          if (player.item !== item || !matches(local.media, now.media)) {
            lanStatus.textContent = "Playback changed. Choose again.";
            renderLan();
            return;
          }
          void controlLan({ action: "play", media: now.media }, "Playback sent to " + d.name + ".");
        }, true));
      } else if (lanPlayback?.id !== d.id) {
        lanControls.append(h("p", { class: "note" }, "Start a library title to play it on this TV."));
      }
      if (lanPlayback?.id === d.id) {
        lanControls.append(h("strong", null, lanPlayback.title));
        for (const [key, label] of [["pause", "Pause"], ["resume", "Resume"], ["stop", "Stop"]]) {
          if (supports(key)) row.append(action(label, () => controlLan({ action: key }, "TV accepted the request.")));
        }
        if (supports("seek") && lanPlayback.duration > 0) {
          const seek = h("input", { type: "range", min: 0, max: Math.ceil(lanPlayback.duration), value: lanPlayback.position,
            "aria-label": "Seek on TV", onchange: e => controlLan({ action: "seek", value: Number(e.target.value) }, "Seek sent to " + d.name + ".") });
          row.append(h("label", { class: "nf-row" }, "Seek", seek));
        }
      }
      if (row.childElementCount) lanControls.append(row);
      if (["airplay", "roku"].includes(d.kind)) {
        lanControls.append(h("p", { class: "note" }, "If your TV asks for an AirPlay code, use AirPlay via Safari while playing the title."));
      }
    }
    renderLan();
    const run = async (task, message = "Device accepted the request.") => {
      if (busy || !active()) return;
      busy = true;
      status.textContent = "Waiting for the device…";
      try { await task(); if (active()) status.textContent = message; }
      catch (e) { if (active()) status.textContent = e.message; }
      finally { busy = false; if (active()) void refresh(); }
    };
    function choose(d) {
      if (busy) return;
      selected = d.id;
      signature = "";
      status.textContent = "Connected to " + d.name;
      if (url) void run(() => send(d.id, { action: "open", url }), d.name + " accepted the page.");
      else void refresh();
    }
    function remote(d, local) {
      const id = d.id;
      const supports = key => d.capabilities.includes(key);
      const command = (action, value) => run(() => send(id, { action, value }));
      const label = h("strong");
      const buttons = h("div", { class: "nf-row" });
      const state = d.state || {};
      const localItem = player.item;
      const libraryOnly = supports("library");
      const canControl = supports("controls") && (!libraryOnly || state.media?.kind === "media");
      if (local.media && supports("play") && (!libraryOnly || local.media.kind === "media")) {
        buttons.append(action("Play on " + d.name, () => run(async () => {
          const now = player.remoteState();
          if (!matches(now.media, local.media) || player.item !== localItem) throw Error("Playback changed. Choose again.");
          await send(id, { action: "play", media: now.media });
          if (valid() && player.item === localItem && matches(now.media, player.remoteState().media)) player.close(now.position);
        }, "Playback sent to " + d.name), true));
      } else if (libraryOnly && !state.media) {
        buttons.append(h("p", { class: "note" }, "Start a library title to play it on " + d.name + "."));
      }
      const search = h("input", { type: "search", maxLength: 200, placeholder: "Search on " + d.name, "aria-label": "Search on device" });
      const searchForm = h("form", { class: "nf-row", onsubmit: e => {
        e.preventDefault();
        if (search.value.trim()) void run(() => send(id, { action: "text", text: search.value.trim() }));
      } }, search, h("button", { class: "btn", type: "submit" }, "Search"));
      const playback = h("div", { class: "nf-row" });
      const toggle = action("Pause", () => command(d.state.paused ? "resume" : "pause"));
      const position = h("span", { class: "note" });
      const range = (name, max, oninput) => h("input", { type: "range", min: 0, max, "aria-label": name,
        onchange: e => oninput(Number(e.target.value)) });
      const scrub = range("Seek", Math.ceil(state.duration || 0), n => command("seek", n));
      const volume = range("Volume", 100, n => command("volume", n / 100));
      const tracks = h("div", { class: "nf-row" });
      for (const [field, op, name] of [["audio","audio","Audio"],["subtitles","subtitle","Subtitles"]]) {
        if (!supports("tracks") || !state[field]?.length) continue;
        const select = h("select", { "aria-label": name, onchange() {
          command(op, Number(this.value)); this.selectedIndex = 0;
        } }, h("option", { disabled: true, selected: true }, name),
        op === "subtitle" && h("option", { value: "-1" }, "Off"),
        state[field].filter(t => t.index >= 0).map(t => h("option", { value: t.index }, t.label)));
        tracks.append(select);
      }
      const live = state.media?.kind === "live";
      if (live && supports("channel")) playback.append(action("Channel −", () => command("channel", -1)), action("Channel +", () => command("channel", 1)));
      if (state.media && canControl) playback.append(toggle, action("Stop", () => command("stop")));
      const back = action("Play here", () => run(async () => {
        const media = d.state.media;
        await player.remoteCommand({ action: "play", media }, session);
        const latest = (await devices()).find(device => device.id === id);
        if (matches(media, latest?.state.media)) await send(id, { action: "stop" });
      }, "Playing here."));
      if (state.media && canControl) playback.append(back);
      controls.replaceChildren(label, buttons, playback);
      if (state.duration > 0 && !live && canControl) controls.append(h("div", { class: "nf-row" }, scrub, position));
      if (state.volume != null && canControl && !libraryOnly) controls.append(h("label", { class: "nf-row" }, "Volume", volume));
      if (tracks.childElementCount) controls.append(tracks);
      if (supports("text")) controls.append(searchForm);
      if (supports("open")) {
        const address = h("input", { type: "url", maxLength: 2000, required: true, placeholder: "https://…", "aria-label": "Page address" });
        controls.append(h("form", { class: "nf-row", onsubmit: e => {
          e.preventDefault();
          void run(() => send(id, { action: "open", url: address.value.trim() }));
        } }, address, h("button", { class: "btn", type: "submit" }, "Send page")));
      }
      controls.append(action("Disconnect", () => {
        if (busy) return;
        selected = null;
        status.textContent = "Disconnected. Playback continues on the device.";
        signature = "";
        void refresh();
      }));
      update = device => {
        const s = d.state = device.state || {};
        label.textContent = s.title || "Ready";
        toggle.textContent = s.paused ? "Resume" : "Pause";
        if (!scrub.matches(":active")) scrub.value = s.position || 0;
        if (!volume.matches(":active")) volume.value = Math.round((s.volume ?? 1) * 100);
        position.textContent = time(s.position || 0) + " / " + time(s.duration || 0);
      };
    }
    function queueOlder() {
      return run(() => session.action("/api/profile/tv-open", {
        method: "POST", body: { url },
      }), "Queued for two minutes. Open Browser on TV. Delivery cannot be confirmed.");
    }
    let revision = 0;
    async function refresh() {
      clearTimeout(refreshTimer);
      if (!active() || busy) return;
      const localMedia = player.remoteState().media;
      if (lan && (lanLocalItem !== player.item || (localMedia || lanLocalMedia) && !matches(localMedia, lanLocalMedia))) renderLan();
      const seq = ++revision;
      try {
        const available = (await devices()).filter(d => d.capabilities.includes(url ? "open" : "play"));
        if (seq !== revision || !active() || busy) return;
        const chosen = available.find(d => d.id === selected);
        if (!chosen && selected && !url) {
          selected = null;
          status.textContent = "Device is no longer available.";
        }
        const local = player.remoteState();
        const s = chosen?.state;
        const next = JSON.stringify([available.map(d => [d.id, d.name, d.capabilities]), selected,
          local.media?.kind, local.media?.id, s?.media?.kind, s?.media?.id, s?.duration, s?.audio, s?.subtitles]);
        if (next !== signature) {
          signature = next;
          list.replaceChildren();
          controls.replaceChildren();
          update = null;
          if (!available.length) {
            if (url) list.append(action("Queue for any older TV browser", queueOlder));
            list.append(h("p", { class: "note" }, "Open Nerdflix on the same server and profile. On TV, check Settings → Advanced. Other players can enable “Receive on this device” here."));
          } else {
            for (const d of available) {
              const label = { tv: "TV", roku: "Roku" }[d.kind] || d.kind;
              const button = action([icon(["tv", "roku"].includes(d.kind) ? "tv" : "cast"), h("span", null, d.name), h("small", null, label)], () => choose(d));
              button.setAttribute("aria-pressed", String(d.id === selected));
              list.append(button);
            }
          }
          if (chosen && !url) remote(chosen, local);
          if (status.textContent === "Looking for devices…" || status.dataset.error) {
            status.textContent = available.length ? url ? "Choose a device to send this page." : "Select a player on this profile." : "No receivers online.";
            delete status.dataset.error;
          }
        }
        if (chosen) update?.(chosen);
      } catch (e) {
        if (seq !== revision || !active()) return;
        signature = "";
        list.replaceChildren();
        controls.replaceChildren();
        status.dataset.error = "1";
        status.textContent = e.status === 404 ? "Update the server for device selection." : e.message;
        if (url && e.status === 404) {
          legacy = true;
          list.append(action("Queue for any older TV browser", queueOlder));
        }
      } finally {
        if (seq === revision && active() && !legacy) refreshTimer = setTimeout(refresh, 2000);
      }
    }
    modal.addEventListener("close", () => { clearTimeout(refreshTimer); modal.remove(); });
    void refresh();
  }

  current = { session, show, cancel, devices, send };
  const button = document.getElementById("connect-tv");
  button.replaceChildren(icon("cast", 22));
  button.hidden = false;
  button.onclick = () => show();
  document.addEventListener("visibilitychange", wake);
  wake();
}

export async function browserReceivers(session) {
  if (current?.session !== session) throw Error("Profile changed");
  return (await current.devices()).filter(d => d.capabilities.includes("open")).map(({ id, name }) => ({ id, name }));
}

export async function sendToReceiver(session, target, url) {
  if (current?.session !== session) throw Error("Profile changed");
  return current.send(target, { action: "open", url }, 11);
}
