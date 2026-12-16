const { invoke } = window.__TAURI__.core;
const form = document.querySelector("form");
const key = document.querySelector("#key");
const ask = document.querySelector("#ask");
const askCode = document.querySelector("#ask-code");
const tuner = document.querySelector("#tuner");
const discover = document.querySelector("#discover");
const tuners = document.querySelector("#tuners");
const folder = document.querySelector("#folder");
const folders = document.querySelector("#folders");
const start = document.querySelector("#start");
const stop = document.querySelector("#stop");
const status = document.querySelector("#status");
const sharingServer = document.querySelector("#sharing-server");
const resume = document.querySelector("#resume");

let running = false;
let saved = false;
let changing = false;
let revision = 0;
let discovering = false;
let initialized = false;
let previousStatus = "";
let names = [];

function syncButtons() {
  const busy = running || changing;
  start.disabled = folder.disabled = ask.disabled = key.disabled = tuner.disabled = resume.disabled = busy;
  discover.disabled = busy || discovering;
  stop.disabled = changing || (!running && !saved);
  for (const button of form.querySelectorAll("#folders button, #tuners button")) button.disabled = busy;
}

function applyView(view) {
  const started = !running && view.running;
  if (!initialized || started) tuner.value = view.tuner ?? tuner.value;
  if (!initialized || view.running || running || saved !== view.resume) resume.checked = view.resume;
  resume.parentElement.hidden = !view.can_resume;
  running = view.running;
  saved = view.resume;
  sharingServer.hidden = !view.server;
  sharingServer.textContent = view.server ? "Sharing server " + view.server : "";
  if (view.status !== previousStatus) {
    previousStatus = view.status;
    status.textContent = view.status;
  }
  if (JSON.stringify(names) !== JSON.stringify(view.folders)) render(view.folders);
  initialized = true;
  syncButtons();
}


function render(next) {
  names = next;
  folders.replaceChildren(...names.map((name) => {
    const row = document.createElement("li");
    row.append(name + " ");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      try {
        render(await invoke("share_remove", { name }));
      } catch (error) {
        status.textContent = String(error);
      }
    });
    remove.disabled = running || changing;
    row.append(remove);
    return row;
  }));
}

discover.addEventListener("click", async () => {
  discovering = discover.disabled = true;
  tuners.replaceChildren();
  status.textContent = "Looking for HDHomeRun tuners…";
  try {
    const results = await invoke("share_find_tuners");
    for (const { id, base } of results) {
      const choice = document.createElement("button");
      choice.type = "button";
      choice.disabled = running || changing;
      choice.textContent = id ? id + " · " + base : base;
      choice.addEventListener("click", () => {
        tuner.value = base;
        status.textContent = "";
        tuner.focus();
      });
      const row = document.createElement("li");
      row.append(choice);
      tuners.append(row);
    }
    if (!running && !changing) status.textContent = results.length ? "Choose a tuner to fill its address." : "No tuners found.";
  } catch (error) {
    if (!running && !changing) status.textContent = String(error);
  } finally {
    discovering = false;
    syncButtons();
  }
});

folder.addEventListener("click", async () => {
  try {
    render(await invoke("share_pick"));
  } catch (error) {
    status.textContent = String(error);
  }
});

async function update(command, args) {
  revision++;
  changing = true;
  syncButtons();
  try {
    applyView(await invoke(command, args));
  } catch (error) {
    status.textContent = String(error);
  } finally {
    changing = false;
    syncButtons();
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const sharingKey = key.value;
  if (!sharingKey.trim()) { status.textContent = "Enter a sharing key, or ask the server to approve this PC."; return; }
  key.value = "";
  void update("share_start", { key: sharingKey, tuner: tuner.value.trim() || null, resume: resume.checked });
});

// Ask the server: show a code, an admin approves it on the server, then sharing starts with the key it issues.
ask.addEventListener("click", async () => {
  ask.disabled = true;
  try {
    const code = await invoke("share_ask");
    askCode.hidden = false;
    askCode.textContent = "Tell the server admin this code: " + code.slice(0, 3) + " " + code.slice(3) + ". Approve it in Settings, Sharing apps.";
    const sharingKey = await invoke("share_wait");
    askCode.hidden = true;
    void update("share_start", { key: sharingKey, tuner: tuner.value.trim() || null, resume: resume.checked });
  } catch (error) {
    askCode.hidden = true;
    status.textContent = String(error);
  } finally {
    ask.disabled = running || changing;
  }
});

// A server admin pressed "Share this PC's folders" on the server's settings page: the key arrives here.
async function takeOffered() {
  try {
    const offered = await invoke("share_take_key");
    if (offered && !running) {
      key.value = offered;
      status.textContent = "The server gave this PC a sharing key. Add a folder, then press Start sharing.";
    }
  } catch {}
}
window.addEventListener("nerdflix-share-key", () => void takeOffered());
void takeOffered();

stop.addEventListener("click", () => void update("share_stop"));

async function refresh() {
  try {
    if (!changing && !document.hidden) {
      const observed = revision;
      const view = await invoke("share_status");
      if (!changing && observed === revision) applyView(view);
    }
  } catch (error) {
    if (!initialized) status.textContent = String(error);
  } finally {
    setTimeout(refresh, 500);
  }
}

void refresh();
