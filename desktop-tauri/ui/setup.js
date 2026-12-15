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
let retry;
let host = null;
let hostBusy = false;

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
  document.querySelector("#mode-panel").hidden = false;
  document.querySelector("#settings-title").textContent = "Servers";
  document.querySelector("#remote-settings-title").hidden = false;
  renderChoices();
  remoteSettings.hidden = state.mode === "server";
  localLibrary.hidden = state.mode === "client";
  document.querySelector("#host-running").textContent = state.running
    ? `Library running. Home network sharing is ${state.lan ? "on" : "off"}.`
    : "Library stopped. Home network sharing is off.";
  document.querySelector("#media-folder").textContent = state.media_folder
    ? `Media folder: ${state.media_folder}`
    : "No media folder selected.";
  openLocal.textContent = state.running ? "Open this library" : "Start this library";
  stopLocal.hidden = !state.running;
  lanSettings.hidden = !state.running;
  lanForm.hidden = !!state.lan;
  lanActive.hidden = !state.lan;
  if (state.running && !state.lan) renderLanAddresses(state.lan_addresses ?? []);
  document.querySelector("#pair-address").textContent = state.lan ? `http://${state.lan.address}/#/pair` : "";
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
        if (confirm(`Revoke access for “${device.name}”? This also stops home network sharing.`)) {
          void serverSetting({ kind: "revoke", id: device.id }, "Device revoked. Home network sharing is off.");
        }
      };
      row.append(device.name, revoke);
      deviceList.append(row);
    }
  }
  window.dispatchEvent(new Event("nerdflix-libraries-changed"));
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
    if (mode === "client") address.focus();
  });
}
lanForm.addEventListener("submit", event => {
  event.preventDefault();
  const address = lanAddress.value.trim() || null;
  const port = document.querySelector("#lan-port").valueAsNumber;
  void serverSetting({ kind: "enable_lan", address, port }, "Home network sharing is on.");
});
document.querySelector("#lan-disable").addEventListener("click", () =>
  void serverSetting({ kind: "disable_lan" }, "Home network sharing is off."));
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
