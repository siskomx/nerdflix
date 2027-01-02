// Device controls on Nerdflix OS (nerdflix-os/README.md): Wi-Fi, sound, screen, files, lock, updates and power.
// The browser extension of Nerdflix OS answers the questions. Everywhere else none of this shows.
import { h, btn, icon, toast } from "./ui.js";
import { fmtBytes, getToken, setToken } from "./api.js";

export const onDevice = () => document.documentElement.dataset.nerdflixOs === "1";

let last = 0;
const asking = new Map();
/** Asks the device to do something, such as os("volume", { level: 40 }). Rejects with a message fit to show. */
export function os(what, more = {}) {
  // Each answer costs an old processor some work, so those who ask the same at the same time share one.
  if (!["status", "about", "drives", "install-choices"].includes(what)) return ask(what, more);
  if (!asking.has(what)) asking.set(what, ask(what, more).finally(() => asking.delete(what)));
  return asking.get(what);
}
function ask(what, more) {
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

// ---- questions ----
/** A dialog in the style of the device. `run` gets the fields by name and may refuse with an error, which shows in place. */
export function dialog({ title, text, fields = [], action, danger, run, cancel }) {
  let done = false;
  const inputs = fields.map(f => h("input", { type: f.type ?? "text", name: f.name, "aria-label": f.label, placeholder: f.label, checked: f.type === "checkbox" ? false : null,
    inputMode: f.pin ? "numeric" : null, maxLength: f.pin ? 8 : 200, autocomplete: "off", autocapitalize: "off" }));
  const say = h("p", { class: "note", role: "alert" });
  const go = h("button", { type: "submit", class: "btn " + (danger ? "danger" : "primary") }, action);
  const close = () => box.close();
  const form = h("form", { class: "os-form", onsubmit: async event => {
    event.preventDefault();
    go.disabled = true;
    say.textContent = "One moment…";
    try { await run(Object.fromEntries(inputs.map(x => [x.name, x.type === "checkbox" ? x.checked : x.value.trim()]))); done = true; close(); }
    catch (error) { say.textContent = error.message; go.disabled = false; inputs.find(x => x.type === "password")?.select(); }
  } }, h("h2", null, title), text && h("p", { class: "note" }, text),
  inputs.map((x, i) => x.type === "checkbox" ? h("label", { class: "chk" }, x, fields[i].label) : x), say,
  h("div", { class: "actions" }, h("button", { type: "button", class: "btn", onclick: close }, "Cancel"), go));
  const box = h("dialog", { class: "os-welcome os-dialog", onclose: () => { box.remove(); if (!done) cancel?.(); } }, form);
  document.body.append(box);
  box.showModal();
}
/** The same, and asks for the PIN when the device has one. */
const guarded = ({ fields = [], ...more }) => dialog({ ...more, fields: [...fields, ...(seen.pin ? [{ name: "pin", label: "Your PIN", type: "password", pin: true }] : [])] });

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

const pinField = (name, label) => ({ name, label, type: "password", pin: true });
const setPin = done => dialog({ title: seen.pin ? "Change the PIN" : "Set a PIN", action: "Save",
  text: "4 to 8 digits. The device asks for it when it starts, wakes up or was left alone. If you forget it, you can only start over.",
  fields: [...(seen.pin ? [pinField("old", "Your PIN now")] : []), pinField("new", "New PIN"), pinField("again", "New PIN once more")],
  run: async ({ old, new: pin, again }) => {
    if (!pin) throw Error("Type a PIN.");
    if (pin !== again) throw Error("The two are not the same.");
    await os("pin", { old, new: pin });
    await refresh();
    toast("The PIN is set.");
    done?.();
  } });
async function lockBox() {
  seen = await os("status");
  const box = h("div");
  const draw = () => box.replaceChildren(
    h("p", { class: "note" }, seen.pin ? "Locked with a PIN when it starts, wakes up, or after the screen switched itself off." : "Anyone who picks up this device can use it. A PIN keeps your accounts and the websites you signed in to private."),
    h("div", { class: "actions" }, h("button", { type: "button", class: "btn" + (seen.pin ? "" : " primary"), onclick: () => setPin(draw) }, seen.pin ? "Change PIN" : "Set a PIN"),
      seen.pin && job("Lock now", () => os("lock"), "", "lock"),
      seen.pin && h("button", { type: "button", class: "btn", onclick: () => dialog({ title: "Remove the PIN?", action: "Remove", danger: true, fields: [pinField("old", "Your PIN")],
        run: async ({ old }) => { await os("pin", { old, new: "" }); await refresh(); draw(); } }) }, "Remove PIN")));
  draw();
  return box;
}

// ---- moving from the stick to the computer's own drive ----
async function installPanel() {
  const choices = await os("install-choices");
  if (!choices.stick) return null;
  const box = h("div");
  const follow = async () => {
    const bar = h("progress", { max: 100, value: 0 }), say = h("p", { class: "note", role: "status" }, "Preparing…");
    box.replaceChildren(h("p", null, "Installing. Leave the stick in and the charger connected."), bar, say);
    while (box.isConnected) {
      const now = await os("install-state").catch(() => ({}));
      if (now.error) { box.replaceChildren(h("p", { role: "alert" }, now.error), h("p", { class: "note" }, "The stick still works as before."), h("div", { class: "actions" }, btn("Try again", "", () => void draw()))); return; }
      if (now.done) { box.replaceChildren(h("h3", null, "Nerdflix OS is installed"), h("p", { class: "note" }, "Switch off, take the stick out and switch on again. Everything you set up came along."), h("div", { class: "actions" }, job("Switch off", () => os("off"), "primary", "power"))); return; }
      if (now.step) { bar.value = now.percent; say.textContent = `${now.step}… ${now.percent}%`; }
      await new Promise(next => setTimeout(next, 1500));
    }
  };
  const draw = async () => {
    const { disks } = await os("install-choices");
    if (!disks.length) return box.replaceChildren(h("p", { class: "note" }, "Nerdflix OS runs from a USB stick. This computer has no drive of its own that it could move to."));
    box.replaceChildren(h("p", { class: "note" }, "Nerdflix OS runs from a USB stick now. On the drive inside this computer it starts quicker and you can take the stick out. Your settings, sign-ins and films come along."),
      ...disks.map(disk => h("div", { class: "os-item" }, icon("drive", 22), h("span", null, disk.name, h("small", null, [fmtBytes(disk.size), disk.holds === "Windows" ? "has Windows on it" : disk.holds && "has files on it"].filter(Boolean).join(" · "))),
        h("button", { type: "button", class: "btn primary", onclick: () => guarded({ title: `Erase ${disk.name}?`, action: "Erase and install", danger: true,
          text: `Everything on this drive of ${fmtBytes(disk.size)}${disk.holds === "Windows" ? ", Windows included," : ""} will be gone for good. Nobody can bring it back.`,
          fields: [{ name: "sure", label: "I have no more use for what is on it", type: "checkbox" }],
          run: async ({ sure, pin }) => {
            if (!sure) throw Error("Tick the box first.");
            let refused;
            os("install", { disk: disk.path, pin }).catch(error => { refused = error; });
            await new Promise(next => setTimeout(next, 1200));
            if (refused) throw refused;
            void follow();
          } }) }, "Install"))));
  };
  const now = await os("install-state").catch(() => ({}));
  if (now.step) void follow(); else await draw();
  return box;
}

// ---- files ----
const KEPT = ["Movies", "TV Shows", "Home videos", "Music", "Books"];
async function filesBox() {
  const box = h("div", { class: "os-list" }), work = h("div");
  let path = [], open = null;
  const follow = async () => {
    for (let now; box.isConnected && (now = await os("copying").catch(() => null)); await new Promise(next => setTimeout(next, 1000))) {
      if (now.end) {
        work.replaceChildren();
        if (now.end === "ok") { toast(`${now.name} is copied.`); void fetch("/api/scan", { method: "POST", headers: { authorization: "Bearer " + getToken() } }).catch(() => {}); }
        else if (now.end !== "Stopped.") toast(now.end, 6000);
        return draw();
      }
      work.replaceChildren(h("div", { class: "os-item" }, h("span", null, "Copying " + now.name, h("progress", { max: now.total || 1, value: now.done })), job("Stop", () => os("copy-stop"))));
    }
  };
  const draw = async () => {
    const at = path.join("/"), here = path[0] === "Drives";
    const [list, space, drives] = await Promise.all([os("files", { path: at }), os("space"), os("drives")]);
    const copy = (from, to, where) => job("Copy to " + where, async () => { await os("copy", { from, to }); open = null; void follow(); await draw(); });
    const row = item => {
      const full = [...path, item.name].join("/"), deep = path.length > 0 && !(here && path.length < 2);
      const tools = open === item.name && h("div", { class: "actions os-tools" },
        ...(here ? KEPT.map(name => copy(full, name, name)) : drives.filter(d => d.folder).map(d => copy(full, "Drives/" + d.folder.split("/").pop(), d.name))),
        !here && h("button", { type: "button", class: "btn danger", onclick: () => dialog({ title: `Delete ${item.name}?`, text: "It is gone for good.", action: "Delete", danger: true, run: async () => { await os("delete", { path: full }); open = null; await draw(); } }) }, "Delete"));
      return h("div", null, h("div", { class: "os-item" }, icon(item.folder ? "folder" : "file", 22),
        item.folder ? h("button", { type: "button", class: "os-open", onclick: () => { path.push(item.name); open = null; void draw().catch(fail); } }, item.name) : h("span", null, item.name, h("small", null, fmtBytes(item.size))),
        deep && h("button", { type: "button", class: "btn", "aria-expanded": String(open === item.name), "aria-label": "What to do with " + item.name, onclick: () => { open = open === item.name ? null : item.name; void draw().catch(fail); } }, "•••")), tools);
    };
    box.replaceChildren(...[
      h("div", { class: "os-row" }, h("span", null, "Free on this device"), h("span", null, `${fmtBytes(space.free)} of ${fmtBytes(space.size)}`)), h("meter", { min: 0, max: space.size, value: space.size - space.free, high: space.size * .9, low: space.size * .9, optimum: 0, "aria-label": "Space in use" }),
      work, path.length > 0 && h("div", { class: "actions" }, btn("Back", "", () => { path.pop(); open = null; return draw(); }), h("strong", null, path.at(-1))),
      ...list.map(row), !list.length && h("p", { class: "note" }, here && path.length === 1 ? "Plug in a USB drive and it shows here." : "This folder is empty. To fill it, plug in a USB drive, open Drives and choose Copy.")].filter(Boolean));
  };
  await draw();
  if ((await os("copying"))?.end === undefined) void follow();
  const again = () => box.isConnected ? void draw().catch(() => { path = []; void draw(); }) : removeEventListener("nf-drives", again);
  addEventListener("nf-drives", again);
  return box;
}

// ---- Settings > Device ----
const later = (title, make) => {
  const body = h("div", null, h("p", { class: "note" }, "One moment…"));
  const seen = new IntersectionObserver(([at]) => {
    if (!at.isIntersecting) return;
    seen.disconnect();
    Promise.resolve().then(make).then(parts => body.replaceChildren(...[parts].flat().filter(Boolean)), error => body.replaceChildren(h("p", { class: "note" }, error.message)));
  }, { rootMargin: "300px" }); // only what comes into view gets loaded
  const panel = h("section", { class: "panel os-panel" }, h("h2", { class: "sec" }, title), body);
  seen.observe(panel);
  return panel;
};
/** What to do on a home page without films yet. */
export const firstFilms = () => h("div", { class: "empty-action" }, h("p", { class: "hint" }, "Plug in a USB drive with films, or add Netflix and other websites to the dock."),
  h("div", { class: "actions" }, h("a", { class: "btn primary", href: "#/settings/device" }, "Copy films from a drive"), h("a", { class: "btn", href: "#/settings/appearance-playback" }, "Add a website")));

/** Everyone may set the sound, the screen and the Wi-Fi. What changes the device itself is for its owner. */
export function devicePanels(owner) {
  if (!onDevice()) return [];
  const install = h("section", { class: "panel os-panel", hidden: true }, h("h2", { class: "sec" }, "Install on this computer"));
  if (owner) void installPanel().then(body => { if (body) { install.append(body); install.hidden = false; install.shown?.(); } }).catch(() => {});
  const all = [
    owner && install,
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
        screen.tv && pick("Show Nerdflix on", [["own", "This screen"], ["tv", "The TV"], ["both", "Both"]], screen.show, to => os("show", { to })),
        toggle("Warmer colours in the evening", screen.warm, on => os("warm", { on })),
        pick("Size of everything", [[1, "Normal"], [1.25, "Larger"], [1.5, "Large"], [2, "Very large"]], screen.scale, to => os("scale", { to: +to })),
        h("p", { class: "note" }, "The screen stays on while a video plays.")];
    }),
    owner && later("Lock", lockBox),
    owner && later("Files", filesBox),
    owner && later("USB drives", async () => {
      const box = h("div", { class: "os-list" });
      const draw = async () => {
        const drives = await os("drives");
        box.replaceChildren(...drives.map(drive => h("div", { class: "os-item" }, icon("drive", 22), h("span", null, drive.name, h("small", null, `${fmtBytes(drive.size)}${drive.folder ? " · Drives/" + drive.folder.split("/").pop() : " · not open"}`)),
          job("Eject", async () => { await os("eject", { device: drive.device }); toast(`You can unplug ${drive.name} now.`); await draw(); }))),
          h("p", { class: "note" }, drives.length ? "Add the drive to a library to play from it, or copy things to this device under Files." : "Plug in a USB drive and it opens by itself."),
          h("div", { class: "actions" }, drives.length ? h("a", { class: "btn primary", href: "#/settings/add-library" }, "Add to a library") : null, job("Look again", draw)));
      };
      await draw();
      const follow = () => box.isConnected ? void draw().catch(fail) : removeEventListener("nf-drives", follow);
      addEventListener("nf-drives", follow);
      return box;
    }),
    owner && later("Clock and keyboard", async () => {
      const boards = await os("keyboards");
      return [await clockRow(), pick("Keyboard", boards.all, boards.now, to => os("keyboard", { to })), h("p", { class: "note" }, "Changing the keyboard restarts the screen.")];
    }),
    owner && later("Paid streaming", async () => streamingBox((await os("about")).streaming)),
    owner && later("Updates", async () => {
      const box = h("div");
      const draw = (version, update) => box.replaceChildren(h("p", null, `Nerdflix OS ${version}`),
        h("p", { class: "note" }, update?.version ? `Version ${update.version} is ready. If it does not work, the device goes back to this one by itself.` : "Security updates install by themselves."),
        h("div", { class: "actions" }, update?.version ? job("Update now", async () => { toast("Updating. Keep the device plugged in.", 8000); await os("update"); }, "primary")
          : job("Look for updates", async () => { const found = await os("update-check"); draw(version, found); if (!found.version) toast("Nerdflix OS is up to date."); })));
      const about = await os("about");
      draw(about.version, about.update);
      return [about.restart && h("div", { class: "os-row" }, h("span", null, "A security update is ready and starts working after a restart."), job("Restart", () => os("restart"), "primary", "restart")), box];
    }),
    later("About this device", async () => {
      const about = await os("about");
      const line = (name, value) => value && h("div", { class: "os-row" }, h("span", null, name), h("span", null, value));
      return [line("Device", about.model), line("Processor", about.processor), line("Memory", about.memory && fmtBytes(about.memory)), line("Address", about.address), line("Based on", about.base),
        h("div", { class: "actions" }, job("Sleep", () => os("sleep"), "", "moon"), job("Restart", () => os("restart"), "", "restart"), job("Switch off", () => os("off"), "", "power"))];
    }),
    owner && later("Library", async () => {
      const about = await os("about");
      const other = () => guarded({ title: "Show another Nerdflix", text: "For when Nerdflix already runs on another computer at home. Its address is in its Settings. The library on this device stays, but does not show.", action: "Connect",
        fields: [{ name: "address", label: "Address, such as nerdflix.local" }], run: async ({ address, pin }) => { if (!address) throw Error("Type an address."); await os("server", { address, pin }); } });
      const box = h("div");
      const share = on => toggle("Let other devices on this network use this library", on, want => seen.pin
        ? new Promise((yes, no) => guarded({ title: want ? "Share this library?" : "Stop sharing?", action: want ? "Share" : "Stop", run: async ({ pin }) => { await os("sharing", { on: want, pin }); yes(); }, cancel: () => no(Error("Nothing changed."))  }))
        : os("sharing", { on: want }));
      box.append(...(about.own
        ? [share(about.sharing), h("p", { class: "note" }, about.address ? `They then find it at http://${about.address}:8080` : "They find it once this device is on the network."), h("div", { class: "actions" }, h("button", { type: "button", class: "btn", onclick: other }, "Show another computer’s Nerdflix"))]
        : [h("p", { class: "note" }, `This device shows ${about.server}.`), h("div", { class: "actions" }, job("Use this device’s own library", () => os("server", { address: "" })))]));
      return box;
    }),
    owner && later("Help", () => [h("p", { class: "note" }, "If something does not work, save a report on a USB drive and send it to whoever helps you. It lists what the device did since it started. It can name your Wi-Fi and your files, but holds no passwords."),
      h("div", { class: "actions" }, job("Save a report", async () => { toast(`Saved as ${await os("report")} on the USB drive.`, 8000); }),
        h("button", { type: "button", class: "btn danger", onclick: () => guarded({ title: "Start over as a new device?", action: "Start over", danger: true, text: "This removes the profiles, history, websites, sign-ins, PIN and Wi-Fi networks.",
          fields: [{ name: "films", label: "Also delete the films and other files, to give the device away", type: "checkbox" }], run: ({ films, pin }) => os("reset", { films, pin }) }) }, "Start over"))]),
  ].filter(Boolean);
  // A long page on a small screen: one tap leads to each part.
  const jump = h("nav", { class: "os-jump", "aria-label": "Device settings" }, all.map(panel => {
    const button = h("button", { type: "button", class: "btn pill", onclick: () => panel.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" }) }, panel.firstChild.textContent);
    if (panel === install) { button.hidden = true; panel.shown = () => { button.hidden = false; }; }
    return button;
  }));
  return [jump, ...all];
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
  if (seen.portal && !was.portal) toast("This Wi-Fi wants you to sign in. Tap the clock.", 8000);
  if (was.drives != null && seen.drives !== was.drives) dispatchEvent(new Event("nf-drives"));
  if (was.drives != null && seen.drives > was.drives) toast("USB drive opened. Find it in Settings > Device > Files.", 6000);
  sheet?.show?.(seen);
}
function closeSheet() { sheet?.remove(); sheet = null; tray?.setAttribute("aria-expanded", "false"); }
function openSheet() {
  const volume = slider("Volume", "vol", seen.volume ?? 0, async level => { await os("volume", { level }); seen = { ...seen, volume: level, muted: false }; sheet?.show(seen); });
  const light = seen.brightness != null && slider("Brightness", "sun", seen.brightness, level => os("brightness", { level }));
  const tile = (ic, name, state, run) => h("button", { type: "button", class: "os-tile" + (state ? " on" : ""), onclick: run }, icon(ic, 24), h("span", null, name), h("small", null, state || ""));
  const tiles = h("div", { class: "os-tiles" }), portal = h("a", { class: "btn primary", href: "http://network-test.debian.org/nm" }, "Sign in to this Wi-Fi");
  const go = () => { closeSheet(); location.hash = "#/settings/device"; };
  sheet = h("div", { class: "os-sheet", role: "dialog", "aria-label": "Quick settings", onclick: event => event.stopPropagation(), onkeydown: event => { if (event.key === "Escape") { closeSheet(); tray.focus(); } } },
    portal, tiles, seen.volume != null && volume, light,
    h("div", { class: "os-power" + (seen.pin ? " four" : "") }, seen.pin && job("Lock", async () => { closeSheet(); await os("lock"); }, "", "lock"), job("Sleep", async () => { closeSheet(); await os("sleep"); }, "", "moon"), job("Restart", () => os("restart"), "", "restart"), job("Off", () => os("off"), "", "power")));
  sheet.show = state => {
    portal.hidden = !state.portal;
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
  if (again && (await os("status").catch(() => ({}))).pin) {
    return new Promise(done => dialog({ title: "Sign in as the owner", action: "Sign in", fields: [pinField("pin", "Your PIN")], run: async ({ pin }) => done(await os("sign-in", { pin })), cancel: () => done(null) }));
  }
  const token = await os("sign-in").catch(() => null);
  if (token) try { localStorage.setItem("nf.device.signed", "1"); } catch {}
  return token;
}

/** On the sign-in page: the owner of this device needs no code, and whoever chose another computer's Nerdflix can go back. */
export function ownerButtons() {
  const place = h("div", { class: "os-owner" });
  os("about").then(about => { place.classList.toggle("own", !about.server); place.append(about.server
    ? h("div", null, h("p", { class: "note" }, `This is the Nerdflix at ${about.server.replace(/^https?:\/\//, "")}.`), job("Use this device’s own library", "", () => os("server", { address: "" })))
    : btn("Sign in as the owner of this device", "", async () => { const token = await deviceToken(true); if (token) { setToken(token); location.reload(); } })); }, () => {});
  return place;
}

/** The folders every device starts with become libraries, so that copied films show up without setting anything up. */
async function firstLibraries() {
  const ask = (path, body) => fetch("/api" + path, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + getToken(), "content-type": "application/json" }, body: body && JSON.stringify(body) }).then(reply => reply.ok ? reply.json() : Promise.reject(Error()));
  if (!(await os("about")).own || (await ask("/libraries")).length) return;
  const kinds = await ask("/categories"), id = (name, type) => (kinds.find(k => k.name === name) ?? kinds.find(k => k.type === type))?.id;
  for (const [name, kind] of [["Movies", "video"], ["TV Shows", "video"], ["Home videos", "video"], ["Music", "audio"], ["Books", "books"]]) await ask("/libraries", { path: "/srv/media/" + name, name, categoryId: id(name, kind) });
}

/** First start: Wi-Fi, time zone, PIN and paid streaming. Each step can be skipped. */
export async function welcome() {
  if (!onDevice() || (await os("screen").catch(() => ({ ready: true }))).ready) return;
  await new Promise(done => {
    const body = h("div", { class: "os-step" });
    const dialog = h("dialog", { class: "os-welcome", oncancel: event => event.preventDefault() }, body);
    const finish = async () => { await os("ready").catch(fail); await firstLibraries().catch(() => {}); dialog.close(); dialog.remove(); done(); };
    const steps = [
      async next => [h("img", { src: "logo.svg", alt: "", width: 72, height: 72 }), h("h1", null, "Welcome to Nerdflix"), h("p", { class: "note" }, "Choose your Wi-Fi. Films on this device also play without it."), wifiBox(next)],
      async () => [h("h1", null, "Where are you?"), h("p", { class: "note" }, "For the clock and the TV guide."), await clockRow()],
      async () => [h("h1", null, "Keep it yours"), await lockBox()],
      async () => [h("h1", null, "Netflix and friends"), streamingBox((await os("about")).streaming),
        (await os("install-choices").catch(() => ({}))).disks?.length > 0 && h("p", { class: "note" }, "You are trying Nerdflix OS from a stick, and nothing on this computer has changed. To keep it, choose Settings > Device > Install on this computer.")],
    ];
    let at = 0;
    const show = async () => {
      if (at >= steps.length) return finish();
      const now = at, next = () => { if (at === now) { at++; void show(); } };
      const parts = await steps[now](next).catch(error => [h("p", { class: "note" }, error.message)]);
      body.replaceChildren(...parts.filter(Boolean), h("div", { class: "actions os-steps" },
        h("span", { class: "os-dots", "aria-label": `Step ${now + 1} of ${steps.length}` }, steps.map((_, i) => h("i", { class: i === now ? "on" : "" }))),
        now > 0 && h("button", { type: "button", class: "btn", onclick: () => { at--; void show(); } }, "Back"),
        h("button", { type: "button", class: "btn primary", onclick: next }, now === steps.length - 1 ? "Start watching" : "Next")));
    };
    document.body.append(dialog);
    dialog.showModal();
    void show();
  });
}
