const { invoke, Channel } = window.__TAURI__.core;
const form = document.querySelector("form");
const token = document.querySelector("#token");
const library = document.querySelector("#library");
const destination = document.querySelector("#destination");
const upload = document.querySelector("#upload");
const cancel = document.querySelector("#cancel");
const status = document.querySelector("#status");
const load = form.querySelector("button");
const scanDiscs = document.querySelector("#disc-scan");
const discImport = document.querySelector("#disc-import");
const drive = document.querySelector("#disc-source");
const video = document.querySelector("#video-options");
const titles = document.querySelector("#disc-titles");
const name = document.querySelector("#disc-name");
const season = document.querySelector("#disc-season");
const episode = document.querySelector("#disc-episode");
const importDisc = document.querySelector("#disc-start");
const eject = document.querySelector("#eject-disc");

let sources = [];

function setBusy(busy) {
  for (const control of [load, upload, scanDiscs, drive, library, importDisc, name, season, episode, titles, eject]) {
    control.disabled = busy;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  load.disabled = true;
  destination.hidden = discImport.hidden = true;
  status.textContent = "Loading libraries…";
  try {
    const { server, libraries, inspectDisc } = await invoke("upload_libraries", { token: token.value });
    library.replaceChildren(...libraries.map(({ id, name }) => new Option(name, id)));
    destination.hidden = libraries.length === 0;
    status.textContent = libraries.length ? "Upload to " + server : "No libraries are available.";
    token.value = "";
    if (inspectDisc && libraries.length) await findDiscs();
  } catch (error) {
    status.textContent = String(error);
  } finally {
    load.disabled = false;
  }
});

async function transfer(action, verb) {
  setBusy(true);
  cancel.hidden = false;
  let pickerCancelled = false;
  try {
    const count = await action();
    pickerCancelled = count === null;
    status.textContent = pickerCancelled ? "No files selected." : verb + " " + count + " file(s) and ran a library scan.";
  } catch (error) {
    status.textContent = String(error);
  } finally {
    token.value = "";
    if (!pickerCancelled) destination.hidden = discImport.hidden = true;
    cancel.hidden = true;
    setBusy(false);
  }
}

upload.addEventListener("click", () => {
  const progress = new Channel();
  progress.onmessage = ({ file, files, sent, total }) => {
    status.textContent = "File " + file + " of " + files + " · " + Math.round(total ? 100 * sent / total : 100) + "%";
  };
  void transfer(() => invoke("upload_files", { library: Number(library.value), progress }), "Uploaded");
});

async function renderDisc() {
  const source = sources.find((source) => source.drive === drive.value);
  video.hidden = true;
  eject.parentElement.hidden = source.kind !== "audio";
  titles.querySelectorAll("label").forEach((label) => label.remove());
  if (source.kind === "audio") {
    importDisc.hidden = false;
    status.textContent = "Audio CD in " + source.drive;
    return;
  }
  importDisc.hidden = true;
  status.textContent = "Reading video titles…";
  const disc = await invoke("upload_disc_titles", { drive: source.drive });
  if (!disc.titles.length) {
    status.textContent = "No video titles found on this disc.";
    return;
  }
  name.value = disc.name;
  for (const title of disc.titles) {
    const entry = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = title.id;
    entry.append(input, "Title " + title.id + " · " + Math.floor(title.secs / 60) + " min");
    titles.append(entry);
  }
  video.hidden = importDisc.hidden = false;
  status.textContent = "Select the titles to import.";
}

async function findDiscs() {
  setBusy(true);
  discImport.hidden = true;
  status.textContent = "Checking optical drives…";
  try {
    const found = await invoke("upload_disc_sources");
    sources = found.sources;
    if (!sources.length) {
      status.textContent = "No supported discs found.";
      return;
    }
    const labels = { audio: "Audio CD", dvd: "DVD", bluray: "Blu-ray" };
    drive.replaceChildren(...sources.map((source) => new Option(source.drive + " · " + labels[source.kind], source.drive)));
    if (sources.some(source => source.drive === found.preferred)) drive.value = found.preferred;
    discImport.hidden = false;
    await renderDisc();
  } catch (error) {
    status.textContent = String(error);
  } finally {
    setBusy(false);
  }
}

scanDiscs.addEventListener("click", findDiscs);

drive.addEventListener("change", async () => {
  setBusy(true);
  try {
    await renderDisc();
  } catch (error) {
    status.textContent = String(error);
  } finally {
    setBusy(false);
  }
});

importDisc.addEventListener("click", () => {
  const source = sources.find((source) => source.drive === drive.value);
  let selection = { kind: "audio", eject: eject.checked };
  if (source.kind !== "audio") {
    const selected = [...titles.querySelectorAll("input:checked")].map((input) => Number(input.value));
    if (!selected.length) {
      status.textContent = "Choose at least one video title.";
      return;
    }
    if (season.valueAsNumber < 1 || episode.valueAsNumber < 1 ||
        !Number.isInteger(season.valueAsNumber) || !Number.isInteger(episode.valueAsNumber) ||
        season.valueAsNumber > 4294967295 || episode.valueAsNumber > 4294967295) {
      status.textContent = "Enter a valid season and first episode.";
      return;
    }
    selection = { kind: "video", titles: selected, name: name.value.trim() || null,
      season: season.valueAsNumber, first_episode: episode.valueAsNumber };
  }
  const progress = new Channel();
  progress.onmessage = (message) => { status.textContent = message; };
  const request = { library: Number(library.value), drive: source.drive, selection };
  void transfer(() => invoke("upload_disc", { request, progress }), "Imported");
});

cancel.addEventListener("click", async () => {
  try {
    await invoke("cancel_upload");
  } catch (error) {
    status.textContent = String(error);
  }
});
