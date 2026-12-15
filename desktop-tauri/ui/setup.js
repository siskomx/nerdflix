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
const localLibrary = document.querySelector("#local-library");
const openLocal = document.querySelector("#open-local");
const stopLocal = document.querySelector("#stop-local");
const localStatus = document.querySelector("#local-status");
const webdavForm = document.querySelector("#webdav");
const tunerForm = document.querySelector("#tuner");
const invoke = window.__TAURI__.core.invoke;
const modeForm = document.querySelector("#host-mode");
const modeSelect = document.querySelector("#mode");
const modeSave = modeForm.querySelector("button");
const modeDescription = document.querySelector("#mode-description");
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
const descriptions = {
  client: "Connect to another Nerdflix server.",
  server: "Run a local library on this device. You can enable LAN sharing and pair devices below.",
  mesh: "Host a local library and browse it alongside selected paired servers in All libraries.",
};

let retry;
let host = null;
let hostBusy = false;
let suggestedAddress = "";

function renderLanAddresses(addresses) {
  const preferred = addresses[0] || "";
  if (!lanAddress.value || lanAddress.value === suggestedAddress) lanAddress.value = preferred;
  suggestedAddress = preferred;
  lanInterfaces.replaceChildren(...addresses.map(address => new Option(address, address)));
  lanHint.textContent = addresses.length > 1
    ? "The preferred interface is filled in. Choose a different address from the list if needed."
    : preferred ? "" : "Enter the private IPv4 address of the interface to share on.";
}

function renderModeSelection() {
  const changed = modeSelect.value !== host.mode;
  modeSave.disabled = !changed || hostBusy;
  const description = descriptions[modeSelect.value];
  modeDescription.textContent = changed ? `${description} Save mode to apply this selection.` : description;
}

function renderHost(state) {
  host = state;
  if (!state) return;
  document.body.dataset.mode = state.mode;
  document.querySelector("#mode-panel").hidden = false;
  modeForm.hidden = false;
  document.querySelector("#settings-title").textContent = "Servers";
  document.querySelector("#remote-settings-title").hidden = false;
  modeSelect.value = state.mode;
  renderModeSelection();
  document.querySelector("#current-mode").textContent = `Saved mode · ${modeSelect.selectedOptions[0].textContent}`;
  remoteSettings.hidden = state.mode === "server";
  localLibrary.hidden = state.mode === "client";
  document.querySelector("#host-running").textContent =
    state.running ? `Local server running · LAN sharing ${state.lan ? "on" : "off"}` : "Local server stopped";
  openLocal.textContent = state.running ? "Open local library" : "Start hosting";
  stopLocal.hidden = !state.running;
  lanSettings.hidden = !state.running;
  lanForm.hidden = !!state.lan;
  lanActive.hidden = !state.lan;
  if (state.running && !state.lan) renderLanAddresses(state.lan_addresses ?? []);
  document.querySelector("#pair-address").textContent = state.lan ? `http://${state.lan.address}/#/pair` : "";
  if (state.devices) {
    deviceList.replaceChildren();
    for (const device of state.devices) {
      const row = document.createElement("li");
      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.textContent = "Revoke access";
      revoke.onclick = () => {
        if (confirm(`Revoke access for “${device.name}”? This also stops LAN sharing.`)) {
          void serverSetting({ kind: "revoke", id: device.id }, "Device revoked. LAN sharing is off.");
        }
      };
      row.append(device.name, revoke);
      deviceList.append(row);
    }
  }
  if (!state.running) deviceList.replaceChildren();
  window.dispatchEvent(new Event("nerdflix-libraries-changed"));
}

async function serverSetting(action, success) {
  if (hostBusy) return;
  hostBusy = true;
  const feedback = action.kind === "mode" || action.kind === "status" ? hostStatus : localStatus;
  try {
    const state = await invoke("host_settings", { action });
    renderHost(state);
    if (action.kind !== "status") feedback.textContent = success || "";
    if (action.kind === "devices" && !state.devices?.length) feedback.textContent = "No devices paired.";
    return true;
  } catch (error) {
    feedback.textContent = String(error);
    try { renderHost(await invoke("host_settings", { action: { kind: "status" } })); } catch {}
    return false;
  } finally {
    hostBusy = false;
    if (host) renderModeSelection();
  }
}

modeSelect.addEventListener("change", () => {
  hostStatus.textContent = "";
  renderModeSelection();
});
modeForm.addEventListener("submit", async event => {
  event.preventDefault();
  clearTimeout(retry);
  if (await serverSetting({ kind: "mode", mode: modeSelect.value }, "Mode saved.")) await loadRemembered();
});
lanForm.addEventListener("submit", event => {
  event.preventDefault();
  const address = lanAddress.value.trim();
  const port = document.querySelector("#lan-port").valueAsNumber;
  void serverSetting({ kind: "enable_lan", address, port }, "LAN sharing is on.");
});
lanSettings.addEventListener("toggle", () => {
  if (lanSettings.open) void serverSetting({ kind: "status" });
});
document.querySelector("#lan-disable").addEventListener("click", () =>
  void serverSetting({ kind: "disable_lan" }, "LAN sharing is off."));
document.querySelector("#load-devices").addEventListener("click", () => void serverSetting({ kind: "devices" }));
approveForm.addEventListener("submit", async event => {
  event.preventDefault();
  const field = document.querySelector("#pair-code");
  if (await serverSetting({ kind: "approve", code: field.value }, "Device approved.")) field.value = "";
});

function setBusy(busy) {
  button.disabled = importButton.disabled = find.disabled = remembered.disabled = busy;
  renameLibrary.disabled = forgetLibrary.disabled = busy;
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
  for (const { id, origin, label } of libraries) {
    const option = new Option(label === origin ? origin : `${label} (${origin})`, id);
    Object.assign(option.dataset, { origin, label });
    remembered.add(option);
  }
  remembered.value = libraries.some(library => library.id === selected) ? selected : "";
  remembered.hidden = rememberedLabel.hidden = !libraries.length;
  libraryActions.hidden = !remembered.value;
}

remembered.addEventListener("change", () => {
  libraryActions.hidden = !remembered.value;
  if (!remembered.value) return;
  address.value = remembered.selectedOptions[0].dataset.origin;
  address.focus();
});

async function manageLibrary(id, label) {
  clearTimeout(retry);
  setBusy(true);
  try {
    await invoke("manage_saved_library", { id, label });
    status.textContent = label === null ? "Server forgotten on this device." : "Server renamed.";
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
openLocal.addEventListener("click", () => void runLocalControl(openLocal, "open"));
stopLocal.addEventListener("click", () => void runLocalControl(stopLocal, "stop"));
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
