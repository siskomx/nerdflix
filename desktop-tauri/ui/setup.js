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

let retry;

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
    status.textContent = label === null ? "Library forgotten on this device." : "Library renamed.";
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
  const label = prompt("Library name", option.dataset.label)?.trim();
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
    localLibrary.hidden = !available;
    if (action === "webdav" && available) localStatus.textContent = "WebDAV library saved.";
    if (action === "tuner" && available) localStatus.textContent = "Tuner channels imported.";
  } catch (error) {
    if (action !== "status") localStatus.textContent = String(error);
  }
}
openLocal.addEventListener("click", () => void controlLocalLibrary("open"));
stopLocal.addEventListener("click", () => void controlLocalLibrary("stop"));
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

void controlLocalLibrary("status");
void loadRemembered().then(() => connect(null));
document.querySelector("#all-libraries").addEventListener("click", () => clearTimeout(retry));
