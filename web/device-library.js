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

  // The token stays in the trusted device window. Store only poster paths
  // under opaque local item IDs, never the token or directory names.
  const posters = element("details"), credential = element("input"), progress = element("p");
  const automatic = element("input"), label = element("label");
  credential.type = "password";
  credential.autocomplete = "off";
  credential.placeholder = "TMDB API read access token";
  credential.setAttribute("aria-label", credential.placeholder);
  automatic.type = "checkbox";
  label.append(automatic, " Find video posters on this device while this window is open");
  progress.setAttribute("role", "status");
  posters.append(element("summary", "Video posters"),
    element("p", "Enabling lookup sends movie and series titles in the current view to TMDB. Scans and filters update the queue. Your token is kept in memory only."),
    credential, label, progress);
  const paths = new Map();
  const validPath = value => typeof value === "string" && /^\/[A-Za-z0-9_-]+\.jpg$/.test(value);
  const keyFor = item => "nerdflix-poster-v1-" + item.id;
  function showPoster(node, path) {
    if (!validPath(path) || node.querySelector("img")) return;
    const image = element("img");
    image.loading = "lazy";
    image.alt = "";
    image.referrerPolicy = "no-referrer";
    image.onerror = () => image.remove();
    image.src = "https://image.tmdb.org/t/p/w185" + path;
    node.prepend(image);
  }
  let queue = new Map(), scan;
  function stopPosters() {
    scan?.abort();
    scan = null;
    progress.textContent = "";
  }
  async function findPoster(query, series, token, signal) {
    const address = new URL("https://api.themoviedb.org/3/search/" + (series ? "tv" : "movie"));
    address.searchParams.set("query", query);
    address.searchParams.set("include_adult", "false");
    const res = await fetch(address, {
      headers: { Authorization: "Bearer " + token }, credentials: "omit", redirect: "error", signal,
    });
    if (!res.ok) throw Error("TMDB lookup stopped (HTTP " + res.status + "). Check your token or retry later.");
    const data = await res.json();
    return data.results?.find(entry => [entry.name, entry.title, entry.original_name, entry.original_title]
      .some(name => name?.toLowerCase() === query.toLowerCase()) && validPath(entry.poster_path))?.poster_path;
  }
  async function enrich(groups, status) {
    stopPosters();
    const token = credential.value.trim();
    if (!token) {
      automatic.checked = false;
      posters.open = true;
      credential.focus();
      progress.textContent = "Enter a TMDB read access token first.";
      return;
    }
    const job = scan = new AbortController();
    let done = 0, matches = 0;
    try {
      for (const [key, group] of groups) {
        if (job.signal.aborted) return;
        const { item } = group[0];
        status.textContent = "Looking up " + (++done) + " of " + groups.size + "…";
        if (!paths.has(key)) {
          const timeout = setTimeout(() => job.abort("timeout"), 10000);
          try {
            paths.set(key, await findPoster(item.series || item.title, !!item.series, token, job.signal));
          } finally { clearTimeout(timeout); }
        }
        if (job.signal.aborted) return;
        const path = paths.get(key);
        if (!path) continue;
        matches++;
        for (const { item, node } of group) {
          showPoster(node, path);
          try { localStorage.setItem(keyFor(item), path); } catch {}
        }
      }
      status.textContent = groups.size ? matches + " of " + done + " titles matched. Posters provided by TMDB." : "No new titles to look up.";
    } catch (error) {
      if (scan !== job) return;
      automatic.checked = false;
      status.textContent = error.message?.startsWith("TMDB") ? error.message : "Poster lookup interrupted. Try again online.";
    }
  }
  automatic.onchange = () => automatic.checked ? enrich(queue, progress) : stopPosters();
  credential.oninput = () => { automatic.checked = false; stopPosters(); };
  function posterControls(item) {
    const panel = element("div"), status = element("p"), image = element("div");
    const key = JSON.stringify([!!item.series, item.series || item.title]);
    const control = button("Look up poster", () => {
      posters.open = true;
      const groups = new Map(automatic.checked ? queue : []);
      groups.set(key, [{ item, node: image }, ...(queue.get(key) || [])]);
      void enrich(groups, status);
    });
    try { showPoster(image, localStorage.getItem(keyFor(item))); } catch {}
    panel.append(image, element("p", "Looking up a poster sends this item's title to TMDB."), control, status);
    return panel;
  }
  function backToGallery(event) {
    if (!playing) return;
    event.preventDefault();
    player.querySelector(".device-close").click();
  }
  document.addEventListener("nerdflix-device-back", backToGallery);

  async function open(item, opener) {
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
      const dismiss = button("Close", () => {
        close();
        (opener.isConnected ? opener : filter).focus();
      });
      dismiss.className = "device-close";
      player.replaceChildren(element("h2", item.title), dismiss, media);
      if (item.kind === "video") player.append(posterControls(item));
      playing = media;
      dismiss.focus({ preventScroll: true });
      player.scrollIntoView({ block: "nearest" });
    } catch (error) { notice.textContent = error.message; }
  }

  async function loadItems(reload = true) {
    const mark = ++generation;
    stopPosters();
    queue = new Map();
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
        const node = button(text, () => open(item, node));
        if (item.kind === "video") {
          let path;
          try { path = localStorage.getItem(keyFor(item)); } catch {}
          if (validPath(path)) showPoster(node, path);
          else {
            const key = JSON.stringify([!!item.series, item.series || item.title]);
            if (!queue.has(key)) queue.set(key, []);
            queue.get(key).push({ item, node });
          }
        }
        content.append(node);
      }
      gallery.replaceChildren(content);
      if (automatic.checked) void enrich(queue, progress);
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
  root.append(actions, posters, player, gallery);
  loadFolders().catch(error => { notice.textContent = error.message; });
  return () => {
    document.removeEventListener("nerdflix-device-back", backToGallery);
    generation++;
    clearTimeout(timer);
    automatic.checked = false;
    credential.value = "";
    stopPosters();
    close();
  };
}
