// Device controls on Nerdflix OS (nerdflix-os/README.md): Wi-Fi, sound, screen, drives, updates and power.
// The browser extension of Nerdflix OS answers the questions. Everywhere else none of this shows.
import { h, btn, icon, toast } from "./ui.js";
import { fmtBytes } from "./api.js";

export const onDevice = () => document.documentElement.dataset.nerdflixOs === "1";

let last = 0;
/** Asks the device to do something, such as os("volume", { level: 40 }). Rejects with a message fit to show. */
export function os(what, more = {}) {
  return new Promise((resolve, reject) => {
    const id = ++last;
    const hear = event => {
      if (event.source !== window || event.data?.nerdflixOsReply !== id) return;
      removeEventListener("message", hear);
      event.data.error ? reject(new Error(event.data.error)) : resolve(event.data.value);
    };
    addEventListener("message", hear);
    postMessage({ nerdflixOs: id, ask: { do: what, ...more } }, location.origin);
  });
}
const fail = error => toast(error.message, 6000);
/** A button that runs a device job, shows that it is busy, and reports what went wrong. */
const job = (label, run, cls = "", ic) => btn(label, cls, async () => { try { await run(); } catch (error) { fail(error); throw error; } }, ic);
const toggle = (label, on, run) => {
  const box = h("input", { type: "checkbox", role: "switch", checked: on, onchange: async () => {
    box.disabled = true;
    try { await run(box.checked); } catch (error) { box.checked = !box.checked; fail(error); }
    box.disabled = false;
  } });
  return h("label", { class: "os-switch" }, h("span", null, label), box);
};
/** Sends at most one request at a time while a slider moves, and always the final position. */
function slider(label, ic, value, send) {
  let busy = false, next = null;
  const input = h("input", { type: "range", min: 0, max: 100, value, "aria-label": label, oninput: () => { next = +input.value; void push(); } });
  const push = async () => {
    if (busy) return;
    busy = true;
    while (next !== null) { const level = next; next = null; await send(level).catch(fail); }
    busy = false;
  };
  const row = h("label", { class: "os-slider" }, icon(ic, 22), input);
  row.show = level => { if (!busy && document.activeElement !== input) input.value = level; };
  return row;
}
const pick = (label, options, value, run) => {
  const select = h("select", { "aria-label": label }, options.map(([id, name]) => h("option", { value: id }, name)));
  select.value = String(value);
  let was = select.value;
  select.onchange = async () => { try { await run(select.value); was = select.value; } catch (error) { select.value = was; fail(error); } };
  return h("label", { class: "os-row" }, h("span", null, label), select);
};

// ---- Wi-Fi ----
export function wifiBox(onJoined) {
  const box = h("div", { class: "os-list", "aria-live": "polite" });
  let open = null;
  const join = async (name, password, hidden) => {
    await os("wifi-join", { name, password, hidden });
    open = null;
    toast(`Connected to ${name}`);
    await draw();
    onJoined?.();
  };
  const form = (name, hidden) => {
    const ssid = h("input", { type: "text", "aria-label": "Network name", placeholder: "Network name", value: name, autocapitalize: "off", autocomplete: "off", hidden: !hidden });
    const pass = h("input", { type: "password", "aria-label": "Wi-Fi password", placeholder: "Password", autocomplete: "off" });
    const say = h("p", { class: "note", role: "status" });
    const go = btn("Connect", "primary", async () => {
      say.textContent = "Connecting…";
      try { await join(ssid.value, pass.value, hidden); } catch (error) { say.textContent = error.message; pass.select(); throw error; }
    });
    pass.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); go.click(); } });
    return h("div", { class: "os-form" }, ssid, pass,
      h("label", { class: "chk" }, h("input", { type: "checkbox", onchange: event => { pass.type = event.target.checked ? "text" : "password"; } }), "Show password"), go, say);
  };
  const forget = net => job("Forget", async () => { await os("wifi-forget", { name: net.name }); open = null; await draw(); });
  const bars = signal => h("span", { class: "os-signal", dataset: { bars: signal > 70 ? 3 : signal > 40 ? 2 : 1 }, title: signal + "%" }, icon("wifi", 22));
  async function draw(scan) {
    let state;
    try { state = await os("wifi", { scan }); } catch (error) { box.replaceChildren(h("p", { class: "note" }, error.message), job("Try again", () => draw(true))); return; }
    if (!state.card) { box.replaceChildren(h("p", { class: "note" }, "This device has no Wi-Fi that works with Nerdflix OS. A network cable, a phone on USB or a USB Wi-Fi stick works too."), h("div", { class: "actions" }, job("Look again", () => draw(true), "", "restart"))); return; }
    // A search that ends while someone types must not throw the password away.
    if (scan && open !== null && box.querySelector(".os-form")) return;
    const row = net => {
      const main = h("button", { type: "button", class: "os-item" + (net.on ? " on" : ""), onclick: async () => {
        if (net.on || open === net.name) { open = open === net.name ? null : net.name; return draw(); }
        if (!net.saved && !net.open) { open = net.name; await draw(); box.querySelector("input[type=password]")?.focus(); return; }
        main.classList.add("busy");
        try { await join(net.name, ""); } catch (error) {
          // The router may have a new password by now.
          fail(error);
          if (!net.open) open = net.name;
          await draw();
        }
      } }, bars(net.signal), h("span", null, net.name), h("small", null, net.on ? "Connected" : net.saved ? "Saved" : net.open ? "No password" : ""));
      const more = open === net.name && (net.on
        ? h("div", { class: "actions" }, job("Disconnect", async () => { await os("wifi-leave", { name: net.name }); await draw(); }), forget(net))
        : h("div", null, form(net.name, false), net.saved && h("div", { class: "actions" }, forget(net))));
      return h("div", null, main, more);
    };
    box.replaceChildren(...[
      toggle("Wi-Fi", state.on, async on => { await os("wifi-power", { on }); setTimeout(() => draw(true), on ? 2500 : 200); }),
      ...(state.on ? [...state.networks.map(row), !state.networks.length && h("p", { class: "note" }, "No networks found yet."),
        open === "" && form("", true),
        h("div", { class: "actions" }, job("Look again", () => draw(true), "", "restart"), btn("Hidden network", "", () => { open = open === "" ? null : ""; return draw(); }))] : []),
    ].filter(Boolean));
  }
  box.replaceChildren(h("p", { class: "note" }, "Looking for networks…"));
  void draw(false).then(() => draw(true));
  return box;
}

// ---- Bluetooth ----
function bluetoothBox() {
  const box = h("div", { class: "os-list", "aria-live": "polite" });
  async function draw(scan) {
    let state;
    try { state = await os("bluetooth", { scan }); } catch (error) { box.replaceChildren(h("p", { class: "note" }, error.message)); return; }
    if (!state.card) { box.replaceChildren(h("p", { class: "note" }, "This device has no Bluetooth.")); return; }
    const row = dev => h("div", { class: "os-item" + (dev.on ? " on" : "") }, icon("bluetooth", 22), h("span", null, dev.name),
      job(dev.on ? "Disconnect" : "Connect", async () => { await os(dev.on ? "bluetooth-leave" : "bluetooth-join", { address: dev.address }); await draw(); }),
      dev.paired && job("Forget", async () => { await os("bluetooth-forget", { address: dev.address }); await draw(); }));
    box.replaceChildren(...[
      toggle("Bluetooth", state.on, async on => { await os("bluetooth-power", { on }); await draw(); }),
      ...(state.on ? [...state.devices.map(row), !state.devices.length && h("p", { class: "note" }, "Put your headphones or speaker in pairing mode, then look for them."),
        h("div", { class: "actions" }, job("Look for devices", () => draw(true), "", "search"))] : []),
    ].filter(Boolean));
  }
  box.replaceChildren(h("p", { class: "note" }, "One moment…"));
  void draw();
  return box;
}

// ---- parts shared by settings and the first start ----
async function clockRow() {
  const { zone, zones } = await os("clock");
  const list = zones.includes(zone) ? zones : [zone, ...zones];
  return pick("Time zone", list.map(name => [name, name.replaceAll("_", " ")]), zone, async to => {
    await os("zone", { to });
    toast("Time zone saved. It shows everywhere after a restart.");
    void refresh();
  });
}
function streamingBox(on) {
  const box = h("div");
  const draw = state => box.replaceChildren(
    h("p", { class: "note" }, state ? "Netflix, Disney+, Prime Video and other paid services can play. Add their websites to the dock."
      : "Netflix, Disney+, Prime Video and others only play with Google’s Widevine module. Turning this on downloads it from Google (about 150 MB) under Google’s terms. The screen restarts afterwards."),
    h("div", { class: "actions" }, state ? job("Turn off", () => os("streaming", { on: false })) : job("Turn on paid streaming", async () => {
      toast("Downloading from Google. This can take a few minutes.", 8000);
      await os("streaming", { on: true });
      draw(true);
    }, "primary")));
  draw(on);
  return box;
}

// ---- Settings > Device ----
const later = (title, make) => {
  const body = h("div", null, h("p", { class: "note" }, "One moment…"));
  Promise.resolve().then(make).then(parts => body.replaceChildren(...[parts].flat().filter(Boolean)), error => body.replaceChildren(h("p", { class: "note" }, error.message)));
  return h("section", { class: "panel os-panel" }, h("h2", { class: "sec" }, title), body);
};
export function devicePanels() {
  if (!onDevice()) return [];
  const sure = (question, run) => async () => { if (confirm(question)) await run(); };
  return [
    later("Wi-Fi", () => wifiBox()),
    later("Sound", async () => {
      const [state, outputs] = await Promise.all([os("status"), os("outputs")]);
      if (!outputs.length) return h("p", { class: "note" }, "No speaker found.");
      return [slider("Volume", "vol", state.volume ?? 0, level => os("volume", { level })),
        pick("Play sound on", outputs.map(out => [out.id, out.name]), outputs.find(out => out.on)?.id ?? outputs[0].id, id => os("output", { id: +id }))];
    }),
    later("Bluetooth", () => bluetoothBox()),
    later("Screen", async () => {
      const [state, screen] = await Promise.all([os("status"), os("screen")]);
      return [state.brightness != null && slider("Brightness", "sun", state.brightness, level => os("brightness", { level })),
        pick("Switch the screen off", [[0, "Never"], [2, "After 2 minutes"], [5, "After 5 minutes"], [10, "After 10 minutes"], [30, "After 30 minutes"], [60, "After an hour"]], screen.idle, minutes => os("idle", { minutes: +minutes })),
        pick("Direction", [["auto", "Turns with the tablet"], ["normal", "Upright"], ["90", "Turned left"], ["180", "Upside down"], ["270", "Turned right"]], screen.turn, to => os("turn", { to })),
        pick("Size of everything", [[1, "Normal"], [1.25, "Larger"], [1.5, "Large"], [2, "Very large"]], screen.scale, to => os("scale", { to: +to })),
        h("p", { class: "note" }, "The screen stays on while a video plays.")];
    }),
    later("Drives", async () => {
      const box = h("div", { class: "os-list" });
      const draw = async () => {
        const drives = await os("drives");
        box.replaceChildren(...drives.map(drive => h("div", { class: "os-item" }, icon("drive", 22), h("span", null, drive.name, h("small", null, `${fmtBytes(drive.size)}${drive.folder ? " · Drives/" + drive.folder.split("/").pop() : " · not open"}`)),
          job("Eject", async () => { await os("eject", { device: drive.device }); toast(`You can unplug ${drive.name} now.`); await draw(); }))),
          h("p", { class: "note" }, drives.length ? "To play what is on a drive, add its folder under My libraries. It is inside Drives." : "Plug in a USB drive and it opens by itself."),
          h("div", { class: "actions" }, drives.length ? h("a", { class: "btn primary", href: "#/settings/add-library" }, "Add to a library") : null, job("Look again", draw)));
      };
      await draw();
      const follow = () => box.isConnected ? void draw().catch(fail) : removeEventListener("nf-drives", follow);
      addEventListener("nf-drives", follow);
      return box;
    }),
    later("Clock and keyboard", async () => {
      const boards = await os("keyboards");
      return [await clockRow(), pick("Keyboard", boards.all, boards.now, to => os("keyboard", { to })), h("p", { class: "note" }, "Changing the keyboard restarts the screen.")];
    }),
    later("Paid streaming", async () => streamingBox((await os("about")).streaming)),
    later("Updates", async () => {
      const box = h("div");
      const draw = (version, update) => box.replaceChildren(h("p", null, `Nerdflix OS ${version}`),
        h("p", { class: "note" }, update?.version ? `Version ${update.version} is ready. If it does not work, the device goes back to this one by itself.` : "Security updates install by themselves."),
        h("div", { class: "actions" }, update?.version ? job("Update now", async () => { toast("Updating. Keep the device plugged in.", 8000); await os("update"); }, "primary")
          : job("Look for updates", async () => { const found = await os("update-check"); draw(version, found); if (!found.version) toast("Nerdflix OS is up to date."); })));
      const about = await os("about");
      draw(about.version, about.update);
      return box;
    }),
    later("About this device", async () => {
      const about = await os("about");
      const line = (name, value) => value && h("div", { class: "os-row" }, h("span", null, name), h("span", null, value));
      const code = h("span", null, "••••");
      return [line("Device", about.model), line("Processor", about.processor), line("Memory", about.memory && fmtBytes(about.memory)), line("Address", about.address), line("Based on", about.base),
        about.local && toggle("Let other devices on this network use this library", about.sharing, on => os("sharing", { on })),
        about.code && h("div", { class: "os-row" }, h("span", null, "Maintenance code", h("small", null, "Ctrl+Alt+F2, sign in as owner")), code, btn("Show", "pill", () => { code.textContent = about.code; })),
        h("div", { class: "actions" }, job("Sleep", () => os("sleep"), "", "moon"), job("Restart", () => os("restart"), "", "restart"), job("Switch off", () => os("off"), "", "power"),
          about.local && job("Start over", sure("Start over as a new device? This removes the profiles, history, websites and Wi-Fi networks on it. Films stay.", () => os("reset")), "danger"))];
    }),
  ];
}

// ---- the status button in the corner, with quick settings behind it ----
let tray, sheet, seen = {};
const clock = () => new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
async function refresh() {
  if (!tray || document.hidden) return;
  const was = seen;
  try { seen = await os("status"); } catch { return; }
  const low = seen.battery != null && !seen.charging && seen.battery <= 15;
  tray.replaceChildren(...[icon(seen.wifi ? "wifi" : seen.cable ? "cable" : "nowifi", 18), seen.muted && icon("mute", 18),
    seen.battery != null && h("span", { class: "os-battery" + (low ? " low" : ""), style: { "--level": seen.battery + "%" } }, (seen.charging ? "⚡" : "") + seen.battery + "%"),
    h("span", { class: "os-clock" }, clock())].filter(Boolean));
  tray.setAttribute("aria-label", ["Device", seen.wifi ? "on Wi-Fi " + seen.wifi : seen.cable ? "on a network cable" : "offline", seen.battery != null && `battery ${seen.battery}%`, clock()].filter(Boolean).join(", "));
  if (low && !(was.battery <= 15)) toast(`Battery ${seen.battery}%. Plug in the charger.`, 8000);
  if (was.drives != null && seen.drives !== was.drives) dispatchEvent(new Event("nf-drives"));
  if (was.drives != null && seen.drives > was.drives) toast("USB drive opened. Find it in Settings > Device > Drives.", 6000);
  sheet?.show?.(seen);
}
function closeSheet() { sheet?.remove(); sheet = null; tray?.setAttribute("aria-expanded", "false"); }
function openSheet() {
  const volume = slider("Volume", "vol", seen.volume ?? 0, async level => { await os("volume", { level }); seen = { ...seen, volume: level, muted: false }; sheet?.show(seen); });
  const light = seen.brightness != null && slider("Brightness", "sun", seen.brightness, level => os("brightness", { level }));
  const tile = (ic, name, state, run) => h("button", { type: "button", class: "os-tile" + (state ? " on" : ""), onclick: run }, icon(ic, 24), h("span", null, name), h("small", null, state || ""));
  const tiles = h("div", { class: "os-tiles" });
  const go = () => { closeSheet(); location.hash = "#/settings/device"; };
  sheet = h("div", { class: "os-sheet", role: "dialog", "aria-label": "Quick settings", onclick: event => event.stopPropagation(), onkeydown: event => { if (event.key === "Escape") { closeSheet(); tray.focus(); } } },
    tiles, seen.volume != null && volume, light,
    h("div", { class: "os-power" }, job("Sleep", async () => { closeSheet(); await os("sleep"); }, "", "moon"), job("Restart", () => os("restart"), "", "restart"), job("Off", () => os("off"), "", "power")));
  sheet.show = state => {
    tiles.replaceChildren(tile(state.cable && !state.wifi ? "cable" : "wifi", state.cable && !state.wifi ? "Cable" : "Wi-Fi", state.wifi || (state.cable ? "Connected" : "Off"), go),
      tile(state.muted ? "mute" : "vol", "Sound", state.volume == null ? "" : state.muted ? "" : state.volume + "%", async () => { await os("mute", { on: !state.muted }).catch(fail); await refresh(); }),
      tile("gear", "All settings", "", go));
    if (state.volume != null) volume.show(state.volume);
    if (light && state.brightness != null) light.show(state.brightness);
  };
  sheet.show(seen);
  document.getElementById("browse-shell").append(sheet);
  tray.setAttribute("aria-expanded", "true");
  sheet.querySelector("button").focus({ preventScroll: true });
}
export function startTray() {
  if (!onDevice() || tray) return;
  tray = h("button", { type: "button", class: "os-tray", "aria-haspopup": "dialog", "aria-expanded": "false", onclick: event => { event.stopPropagation(); sheet ? closeSheet() : openSheet(); void refresh(); } }, clock());
  document.getElementById("profile-slot").before(tray);
  addEventListener("click", closeSheet);
  addEventListener("hashchange", closeSheet);
  document.addEventListener("visibilitychange", refresh);
  // Often enough to notice a drive or an unplugged charger, seldom enough to let an old processor rest.
  setInterval(refresh, 10000);
  setInterval(() => { if (sheet) void refresh(); }, 2500);
  void refresh();
}

/** The device holds its own admin code, so nobody has to type it. Only the first time, so that signing out stays possible. */
export async function deviceToken(again) {
  if (!onDevice()) return null;
  try { if (!again && localStorage.getItem("nf.device.signed")) return null; } catch {}
  const token = await os("sign-in").catch(() => null);
  if (token) try { localStorage.setItem("nf.device.signed", "1"); } catch {}
  return token;
}

/** First start: Wi-Fi, time zone and keyboard, paid streaming. Each step can be skipped. */
export async function welcome() {
  if (!onDevice() || (await os("screen").catch(() => ({ ready: true }))).ready) return;
  await new Promise(done => {
    const body = h("div", { class: "os-step" });
    const dialog = h("dialog", { class: "os-welcome", oncancel: event => event.preventDefault() }, body);
    const finish = async () => { await os("ready").catch(fail); dialog.close(); dialog.remove(); done(); };
    const steps = [
      async next => [h("img", { src: "logo.svg", alt: "", width: 72, height: 72 }), h("h1", null, "Welcome to Nerdflix"), h("p", { class: "note" }, "Choose your Wi-Fi. Films on this device also play without it."), wifiBox(next)],
      async () => [h("h1", null, "Where are you?"), h("p", { class: "note" }, "For the clock and the TV guide."), await clockRow()],
      async () => [h("h1", null, "Netflix and friends"), streamingBox((await os("about")).streaming)],
    ];
    let at = 0;
    const show = async () => {
      if (at >= steps.length) return finish();
      const now = at, next = () => { if (at === now) { at++; void show(); } };
      const parts = await steps[now](next).catch(error => [h("p", { class: "note" }, error.message)]);
      body.replaceChildren(...parts, h("div", { class: "actions os-steps" },
        h("span", { class: "os-dots", "aria-label": `Step ${now + 1} of ${steps.length}` }, steps.map((_, i) => h("i", { class: i === now ? "on" : "" }))),
        now > 0 && h("button", { type: "button", class: "btn", onclick: () => { at--; void show(); } }, "Back"),
        h("button", { type: "button", class: "btn primary", onclick: next }, now === steps.length - 1 ? "Start watching" : "Next")));
    };
    document.body.append(dialog);
    dialog.showModal();
    void show();
  });
}
