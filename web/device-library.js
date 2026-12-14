import { browserBatch } from "./library-engine.js";

function element(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}
function button(label, task) {
  const node = element("button", label);
  node.type = "button";
  node.onclick = task;
  return node;
}

function bridgeForPage() {
  if (window.hmpLocal?.call) return window.hmpLocal.call;
  if (window.NerdflixDevice?.postMessage) {
    const pending = new Map();
    let next = 0;
    window.NerdflixDevice.onmessage = event => {
      const message = JSON.parse(event.data);
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(Error(message.error));
      else request.resolve(message.value);
    };
    return (method, args) => new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => { pending.delete(id); reject(Error("Device library did not answer")); }, 120_000);
      pending.set(id, { resolve, reject, timer });
      window.NerdflixDevice.postMessage(JSON.stringify({ id, method, args }));
    });
  }
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) return (method, args) => invoke("device_library", { method, args });
  return null;
}

export function deviceLibrary(root, call = bridgeForPage()) {
  root.classList.add("device-library");
  const notice = element("p");
  notice.setAttribute("role", "status");
  root.replaceChildren(element("h1", "On this device"), notice);
  if (!call) {
    notice.textContent = "Opening device folders requires the Nerdflix desktop or Android app.";
    return;
  }
  const actions = element("div"), gallery = element("div"), folders = element("select"), type = element("select"),
    filter = element("input"), player = element("div");
  actions.className = "device-actions";
  gallery.className = "device-gallery";
  player.className = "device-player";
  filter.type = "search";
  filter.placeholder = "Search device library";
  filter.setAttribute("aria-label", filter.placeholder);
  folders.setAttribute("aria-label", "Media folder");
  type.setAttribute("aria-label", "Media type");
  for (const [id, label] of [["", "All media"], ["video", "Video"], ["audio", "Audio"], ["photo", "Photos"]]) {
    type.add(new Option(label, id));
  }
  let generation = 0, activeFolder = "", source, playing, timer, cache;

  async function loadFolders() {
    const list = await call("list", {});
    folders.replaceChildren(new Option("All folders", ""), ...list.map(f => new Option(f.label, f.id)));
    if (!list.some(folder => folder.id === activeFolder)) activeFolder = "";
    folders.value = activeFolder;
    await loadItems();
  }

  function close() {
    if (playing instanceof HTMLMediaElement) {
      playing.pause();
      playing.removeAttribute("src");
      playing.load();
    }
    playing = null;
    source = null;
    player.replaceChildren();
  }

  async function open(item) {
    try {
      close();
      source = item.id;
      const url = await call("url", { id: item.id });
      if (source !== item.id || !root.isConnected) return;
      const media = element(item.kind === "photo" ? "img" : item.kind === "audio" ? "audio" : "video");
      media.src = url;
      media.onerror = () => { notice.textContent = "This file could not be opened."; };
      if (media instanceof HTMLMediaElement) {
        media.controls = true;
        const key = "nerdflix-device-resume-" + item.id;
        media.onloadedmetadata = () => {
          let position = 0;
          try { position = Number(localStorage.getItem(key)); } catch {}
          if (Number.isFinite(position) && position > 0 && position < media.duration - 10) media.currentTime = position;
          void media.play().catch(() => {});
        };
        const save = () => { try {
          if (media.ended) localStorage.removeItem(key);
          else if (media.currentTime > 0) localStorage.setItem(key, String(media.currentTime));
        } catch {} };
        media.onpause = save;
        media.onended = save;
      } else media.alt = item.title;
      player.replaceChildren(element("h2", item.title), button("Close", close), media);
      playing = media;
      player.scrollIntoView({ block: "nearest" });
    } catch (error) { notice.textContent = error.message; }
  }

  async function loadItems(reload = true) {
    const mark = ++generation;
    try {
      if (reload || !cache) {
        const data = await call("items", { folder: activeFolder });
        if (mark !== generation) return;
        cache = data.map(({ id, name }) => ({ id, name }));
      }
      const request = { version: 1, generation: mark, op: "device_catalog", files: cache,
        kind: type.value || null, query: filter.value };
      const response = window.__TAURI__ ? await call("batch", { request }) :
        await browserBatch(request).catch(() => call("batch", { request }));
      if (mark !== generation) return;
      if (response.version !== 1 || response.generation !== mark || !Array.isArray(response.result)) {
        throw Error("Device library rules are unavailable");
      }
      const ids = new Set(cache.map(file => file.id));
      const content = document.createDocumentFragment();
      for (const item of response.result) if (ids.has(item.id)) {
        const text = item.series ? item.series + " · S" + item.season + " E" + item.episode : item.title;
        content.append(button(text, () => open(item)));
      }
      gallery.replaceChildren(content);
      notice.textContent = response.result.length ? "" : "No media in this view.";
    } catch (error) {
      if (mark === generation) notice.textContent = error.message;
    }
  }

  async function mutate(method, args) {
    if (actions.inert) return;
    actions.inert = true;
    notice.textContent = method === "scan" ? "Scanning selected folders…" : "";
    try {
      const value = await call(method, args);
      if (method === "add" && typeof value?.id === "string") activeFolder = value.id;
      cache = null;
      await loadFolders();
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      actions.inert = false;
    }
  }

  folders.onchange = () => { activeFolder = folders.value; loadItems(); };
  type.onchange = () => loadItems(false);
  filter.oninput = () => { clearTimeout(timer); timer = setTimeout(() => loadItems(false), 200); };
  actions.append(folders, type, filter, button("Add folder", () => mutate("add", {})),
    button("Scan", () => mutate("scan", { folder: activeFolder })),
    button("Remove folder", () => {
      if (activeFolder && confirm("Remove this folder from the device library?")) {
        close();
        mutate("remove", { folder: activeFolder });
      }
    }));
  root.append(actions, player, gallery);
  loadFolders().catch(error => { notice.textContent = error.message; });
  return close;
}
