const form = document.querySelector("#connect-form");
const address = document.querySelector("#address");
const status = document.querySelector("#status");
const button = form.querySelector("button");
const find = document.querySelector("#find");
const servers = document.querySelector("#local-servers");
const importButton = document.querySelector("#import");
const remembered = document.querySelector("#remembered");
const rememberedLabel = document.querySelector("#remembered-label");
const libraryActions = document.querySelector("#library-actions");
const renameLibrary = document.querySelector("#rename-library");
const forgetLibrary = document.querySelector("#forget-library");
const libraryAddresses = document.querySelector("#library-addresses");
const localLibrary = document.querySelector("#local-library");
const openLocal = document.querySelector("#open-local");
const stopLocal = document.querySelector("#stop-local");
const localStatus = document.querySelector("#local-status");
const webdavForm = document.querySelector("#webdav");
const tunerForm = document.querySelector("#tuner");
const invoke = window.__TAURI__.core.invoke;
const choices = [...document.querySelectorAll("#setup-choices button")];
const remoteSettings = document.querySelector("#remote-settings");
const hostStatus = document.querySelector("#host-settings-status");
const lanSettings = document.querySelector("#lan-settings");
const lanForm = document.querySelector("#lan-enable");
const lanAddress = document.querySelector("#lan-address");
const lanInterfaces = document.querySelector("#lan-interfaces");
const lanHint = document.querySelector("#lan-hint");
const lanActive = document.querySelector("#lan-active");
const approveForm = document.querySelector("#approve-device");
const deviceList = document.querySelector("#host-devices");
const networkToggle = document.querySelector("#network-toggle");
const addMedia = document.querySelector("#add-media");
const addMediaSettings = document.querySelector("#add-media-settings");
const scanLocal = document.querySelector("#scan-local");
let retry;
let host = null;
let hostBusy = false;
let scanTime;

function renderLanAddresses(addresses) {
  lanInterfaces.replaceChildren(...addresses.map(address => new Option(address, address)));
  lanHint.textContent = addresses.length
    ? "Nerdflix chooses a private network address unless you specify one."
    : "Enter the private IPv4 address of this PC.";
}

function renderChoices() {
  for (const choice of choices) {
    choice.disabled = hostBusy;
    choice.setAttribute("aria-pressed", String(choice.dataset.mode === host?.mode));
  }
}

function renderHost(state) {
  host = state;
  if (!state) return;
  document.body.dataset.mode = state.mode;
  const mark = document.querySelector(".hybrid-sidebar .brand img");
  if (mark.hidden) {
    mark.src = "nerdflix-mark.svg";
    mark.hidden = false;
  }
  for (const section of document.querySelectorAll("[data-local-section]")) section.hidden = !state.running;
  document.querySelector("#mode-panel").hidden = false;
  document.querySelector("#settings-title").textContent = document.body.dataset.hybridPage === "server" ? "My server" : "Settings";
  document.querySelector("#remote-settings-title").hidden = false;
  renderChoices();
  remoteSettings.hidden = state.mode === "server";
  localLibrary.hidden = false;
  const running = document.querySelector("#host-running");
  running.dataset.running = state.running;
  running.textContent = state.running ? "● Running on this PC" : "Server stopped";
  document.querySelector("#host-summary").textContent = [
    state.title_count != null ? `${state.title_count.toLocaleString()} titles` : null,
    state.media_names?.length ? `${state.media_names.length} ${state.media_names.length === 1 ? "WebDAV library" : "WebDAV libraries"}` : null,
    state.media_folder ? "1 media folder" : null,
    scanTime ? `Last scan ${scanTime.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : null,
  ].filter(Boolean).join(" · ");
  document.querySelector("#media-folder").textContent = state.media_folder
    ? state.media_folder : "No local media folder selected.";
  const mediaLibraries = document.querySelector("#media-libraries");
  mediaLibraries.replaceChildren(...(state.media_names ?? []).map(name => {
    const row = document.createElement("li");
    row.textContent = name;
    return row;
  }));
  mediaLibraries.hidden = !mediaLibraries.childElementCount;
  openLocal.textContent = state.running ? "Open this library" : "Start server";
  stopLocal.hidden = !state.running;
  scanLocal.hidden = !state.running;
  addMedia.hidden = state.mode === "client";
  addMediaSettings.hidden = state.mode === "client";
  document.querySelector(".server-advanced").hidden = state.mode === "client";
  lanSettings.hidden = !state.running;
  document.querySelector("#network-stopped").hidden = state.running;
  networkToggle.setAttribute("aria-checked", String(!!state.lan));
  lanForm.hidden = !state.running || !!state.lan;
  lanActive.hidden = !state.lan;
  if (state.running && !state.lan) renderLanAddresses(state.lan_addresses ?? []);
  document.querySelector("#pair-address").textContent = state.lan ? `http://${state.lan.address}/#/pair` : "";
  renderPairProfiles(state.profiles ?? []);
  deviceList.replaceChildren();
  document.querySelector("#device-count").textContent = !state.running
    ? "" : !state.devices ? "Paired devices unavailable." : state.devices.length
      ? `${state.devices.length} paired` : "No devices paired yet.";
  if (state.devices) {
    for (const device of state.devices) {
      const row = document.createElement("li");
      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.textContent = "Revoke access";
      revoke.setAttribute("aria-label", `Revoke access for ${device.name}`);
      revoke.onclick = () => {
        if (confirm(`Revoke access for “${device.name}”?`)) {
          void serverSetting({ kind: "revoke", id: device.id }, "Device revoked.");
        }
      };
      row.append(device.name, revoke);
      deviceList.append(row);
    }
  }
  document.querySelector("#autostart").checked = state.autostart;
  document.querySelector("#conversion").textContent = state.conversion
    ? "FFmpeg is installed. Videos that a device cannot play are converted, and subtitles work."
    : "Install FFmpeg to convert videos that a device cannot play and to show subtitles.";
  document.querySelector("#install-ffmpeg").hidden = state.conversion !== false;
  window.dispatchEvent(new Event("nerdflix-libraries-changed"));
}
document.querySelector("#autostart").addEventListener("change", event =>
  void serverSetting({ kind: "autostart", enabled: event.target.checked }, event.target.checked
    ? "Nerdflix starts with Windows and shares again." : "Nerdflix no longer starts with Windows."));
document.querySelector("#install-ffmpeg").addEventListener("click", async event => {
  event.target.disabled = true;
  localStatus.textContent = "Installing FFmpeg…";
  try {
    localStatus.textContent = await invoke("install_helper", { helper: "ffmpeg" })
      ? "FFmpeg is installed. Stop and start the server to use it." : "";
  } catch (error) {
    localStatus.textContent = String(error);
  } finally { event.target.disabled = false; }
});
window.addEventListener("nerdflix-host-changed", () => void serverSetting({ kind: "status" }));

const pairProfile = document.querySelector("#pair-profile");
// Guest comes first and is the default. An empty value asks the host to create it.
function renderPairProfiles(profiles) {
  const guest = profiles.find(profile => profile.name === "Guest");
  const previous = pairProfile.value;
  pairProfile.replaceChildren(
    new Option("Guest", guest?.id ?? ""),
    ...profiles.filter(profile => profile !== guest).map(({ id, name }) =>
      new Option(id === 1 ? `${name} (your own history)` : name, id)),
  );
  if ([...pairProfile.options].some(option => option.value === previous)) pairProfile.value = previous;
}

async function serverSetting(action, success) {
  if (hostBusy) return;
  hostBusy = true;
  renderChoices();
  const feedback = action.kind === "setup" || action.kind === "status" ? hostStatus : localStatus;
  if (action.kind === "setup") feedback.textContent = action.mode === "server"
    ? "Preparing the library on this PC…" : "Updating library setup…";
  try {
    const state = await invoke("host_settings", { action });
    renderHost(state);
    if (action.kind !== "status") feedback.textContent = success || "";
    if (action.kind === "setup" && action.mode === "server") {
      feedback.textContent = state.running ? "Your library is ready."
        : "Start this library when you are ready to choose a media folder.";
    }
    return true;
  } catch (error) {
    feedback.textContent = String(error);
    try { renderHost(await invoke("host_settings", { action: { kind: "status" } })); } catch {}
    return false;
  } finally {
    hostBusy = false;
    renderChoices();
  }
}

for (const choice of choices) {
  choice.addEventListener("click", async () => {
    clearTimeout(retry);
    const mode = choice.dataset.mode;
    if (mode === "client" && host?.running &&
        !confirm("Stop the library and home network sharing on this PC?")) return;
    if (!await serverSetting({ kind: "setup", mode })) return;
    await loadRemembered();
    if (mode === "mesh") document.querySelector("#all-libraries").click();
    if (mode === "server") document.querySelector("#my-server").click();
    if (mode === "client") address.focus();
  });
}
lanForm.addEventListener("submit", event => {
  event.preventDefault();
  const address = lanAddress.value.trim() || null;
  const port = document.querySelector("#lan-port").valueAsNumber;
  void serverSetting({ kind: "enable_lan", address, port }, "Home network sharing is on.");
});
networkToggle.addEventListener("click", () => {
  if (host?.lan) {
    void serverSetting({ kind: "disable_lan" }, "Home network sharing is off.");
  } else {
    lanForm.closest("details").open = true;
    lanForm.querySelector("button").focus();
  }
});
document.querySelector("#load-devices").addEventListener("click", () => void serverSetting({ kind: "devices" }));
approveForm.addEventListener("submit", async event => {
  event.preventDefault();
  const field = document.querySelector("#pair-code");
  if (await serverSetting({ kind: "approve", code: field.value, profile: Number(pairProfile.value) || null }, "Device approved.")) {
    field.value = "";
    pairProfile.selectedIndex = 0;
  }
});

function setBusy(busy) {
  button.disabled = importButton.disabled = find.disabled = remembered.disabled = busy;
  renameLibrary.disabled = forgetLibrary.disabled = libraryAddresses.disabled = busy;
  for (const result of servers.querySelectorAll("button")) result.disabled = busy;
}

async function openConnection(command, args) {
  clearTimeout(retry);
  setBusy(true);
  status.textContent = "Connecting…";
  try {
    await invoke(command, args);
    status.textContent = "";
    await loadRemembered();
  } catch (error) {
    status.textContent = String(error);
    if (command === "connect" && args.address === null) {
      retry = setTimeout(() => { if (!address.value) void connect(null); }, 5000);
    }
  } finally {
    setBusy(false);
  }
}

async function loadRemembered() {
  const selected = remembered.value;
  const libraries = await invoke("remembered_servers").catch(() => []);
  remembered.options.length = 1;
  for (const { id, origin, label, alternates } of libraries) {
    const option = new Option(label === origin ? origin : `${label} (${origin})`, id);
    Object.assign(option.dataset, { origin, label, alternates: (alternates ?? []).join(", ") });
    remembered.add(option);
  }
  remembered.value = libraries.some(library => library.id === selected) ? selected : "";
  remembered.hidden = rememberedLabel.hidden = !libraries.length;
  libraryActions.hidden = !remembered.value;
}

// Offer other Nerdflix libraries on the network once per launch. Pairing still needs approval on that library.
let nearbyOffered = false;
async function offerNearby() {
  if (nearbyOffered) return;
  nearbyOffered = true;
  const declined = JSON.parse(localStorage.getItem("nearby-declined") ?? "[]");
  const known = new Set([...remembered.options].map(option => option.dataset.origin).filter(Boolean));
  const found = (await invoke("find_servers").catch(() => [])).map(origin => origin.replace(/\/$/, ""));
  const origin = found.find(item => !known.has(item) && !declined.includes(item));
  if (!origin) return;
  document.querySelector("#nearby-origin").textContent = origin;
  const banner = document.querySelector("#nearby");
  banner.hidden = false;
  document.querySelector("#nearby-connect").onclick = () => { banner.hidden = true; address.value = origin; void connect(origin); };
  document.querySelector("#nearby-skip").onclick = () => {
    banner.hidden = true;
    localStorage.setItem("nearby-declined", JSON.stringify([...declined, origin]));
  };
}

remembered.addEventListener("change", () => {
  libraryActions.hidden = !remembered.value;
  if (!remembered.value) return;
  address.value = remembered.selectedOptions[0].dataset.origin;
  address.focus();
});

async function manageLibrary(id, label, addresses = null) {
  clearTimeout(retry);
  setBusy(true);
  try {
    await invoke("manage_saved_library", { id, label, addresses });
    status.textContent = addresses ? "Addresses saved." : label === null ? "Server forgotten on this device." : "Server renamed.";
    await loadRemembered();
    return true;
  } catch (error) {
    status.textContent = String(error);
    return false;
  } finally {
    setBusy(false);
  }
}

renameLibrary.addEventListener("click", () => {
  const option = remembered.selectedOptions[0];
  if (!option?.value) return;
  const label = prompt("Server name", option.dataset.label)?.trim();
  if (label) void manageLibrary(option.value, label);
});

libraryAddresses.addEventListener("click", () => {
  const option = remembered.selectedOptions[0];
  if (!option?.value) return;
  const entered = prompt("Other addresses of this same server, separated by commas. For example its Tailscale name or domain. " +
    "Nerdflix uses the one that answers. Each address asks you to sign in once.", option.dataset.alternates);
  if (entered !== null) void manageLibrary(option.value, null, entered.split(",").map(value => value.trim()).filter(Boolean));
});

forgetLibrary.addEventListener("click", async () => {
  const option = remembered.selectedOptions[0];
  if (!option?.value || !confirm(`Forget “${option.dataset.label}” on this device? This closes its player and requires a new sign-in when added again.`)) return;
  if (await manageLibrary(option.value, null) && address.value === option.dataset.origin) address.value = "";
});

const connect = (address) => openConnection("connect", { address });
find.addEventListener("click", async () => {
  clearTimeout(retry);
  setBusy(true);
  servers.hidden = true;
  servers.replaceChildren();
  status.textContent = "Looking for Nerdflix on your local network…";
  try {
    const found = await invoke("find_servers");
    for (const origin of found) {
      const item = document.createElement("li");
      const choose = document.createElement("button");
      choose.type = "button";
      choose.textContent = origin;
      choose.addEventListener("click", () => {
        address.value = origin;
        address.focus();
      });
      item.append(choose);
      servers.append(item);
    }
    servers.hidden = !found.length;
    status.textContent = found.length
      ? "Choose an address, then select Connect."
      : "No local servers found. You can still enter an address.";
  } catch (error) {
    status.textContent = String(error);
  } finally {
    setBusy(false);
  }
});
importButton.addEventListener("click", () => void openConnection("import_electron_server"));
async function controlLocalLibrary(action, options = {}) {
  try {
    const available = await invoke("local_library", { action, ...options });
    if (action === "webdav" && available) localStatus.textContent = "WebDAV library saved.";
    if (action === "tuner" && available) localStatus.textContent = "Tuner channels imported.";
    if (action === "scan" && available) {
      scanTime = new Date();
      localStatus.textContent = "Library scan complete.";
    }
  } catch (error) {
    localStatus.textContent = String(error);
  } finally {
    await serverSetting({ kind: "status" });
  }
}
async function runLocalControl(button, action) {
  if (button.disabled) return;
  button.disabled = true;
  localStatus.textContent = "";
  try {
    await controlLocalLibrary(action);
  } finally {
    button.disabled = false;
  }
}
openLocal.addEventListener("click", () => {
  if (host?.mode === "client") void serverSetting({ kind: "setup", mode: "server" });
  else void runLocalControl(openLocal, "open");
});
scanLocal.addEventListener("click", () => void runLocalControl(scanLocal, "scan"));
addMedia.addEventListener("click", () => {
  addMediaSettings.open = !addMediaSettings.open;
  if (addMediaSettings.open) document.querySelector("#webdav-address").focus();
});
addMediaSettings.addEventListener("toggle", () => addMedia.setAttribute("aria-expanded", String(addMediaSettings.open)));
stopLocal.addEventListener("click", () => {
  if (confirm("Stop this library? Other devices will lose access and current recordings will stop.")) {
    void runLocalControl(stopLocal, "stop");
  }
});
document.querySelector("#choose-recordings").addEventListener("click", () => void controlLocalLibrary("recordings"));
tunerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = tunerForm.querySelector("button");
  if (submit.disabled) return;
  const tuner = {
    url: document.querySelector("#tuner-url").value.trim(),
    guide: document.querySelector("#tuner-guide").value.trim() || null,
  };
  submit.disabled = true;
  localStatus.textContent = "Importing tuner channels…";
  try {
    await controlLocalLibrary("tuner", { tuner });
  } finally {
    submit.disabled = false;
  }
});
webdavForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = webdavForm.querySelector("button");
  if (submit.disabled) return;
  const password = document.querySelector("#webdav-password");
  const webdav = {
    address: document.querySelector("#webdav-address").value.trim(),
    username: document.querySelector("#webdav-user").value,
    password: password.value,
  };
  password.value = "";
  submit.disabled = true;
  localStatus.textContent = "Indexing WebDAV library…";
  try {
    await controlLocalLibrary("webdav", { webdav });
  } finally {
    submit.disabled = false;
  }
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void connect(address.value);
});

void serverSetting({ kind: "status" }).then(async () => {
  await loadRemembered();
  void offerNearby();
  if (!host || host.mode === "client") await connect(null);
});
document.querySelector("#all-libraries").addEventListener("click", () => clearTimeout(retry));
window.addEventListener("nerdflix-server-settings", () => {
  clearTimeout(retry);
  document.querySelector("#servers-tab").click();
  void serverSetting({ kind: "status" });
});
window.addEventListener("nerdflix-all-libraries", () => {
  clearTimeout(retry);
  document.querySelector("#all-libraries").click();
});
