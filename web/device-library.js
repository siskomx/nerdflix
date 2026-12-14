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
  let generation = 0, shownGeneration = -1, folderRequest = 0, disposed = false;
  let activeFolder = "", current, timer, cache, shown = new Map();
  const resumeKey = id => "nerdflix-device-resume-" + id, seenKey = id => "nerdflix-device-seen-" + id;
  const stored = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const openers = new Map();
  const status = item => stored(resumeKey(item.id)) ? " · resume" : stored(seenKey(item.id)) ? " ✓" : "";
  const name = item => item.series ? item.series + " · S" + item.season + " E" + item.episode : item.title;
  function relabel(item) {
    const node = openers.get(item.id);
    if (node?.lastChild) node.lastChild.textContent = name(item) + status(item);
  }
  async function deviceBatch(request) {
    const resultOf = response => {
      if (response.version !== 1 || response.generation !== request.generation || response.result == null) {
        throw Error("Device library rules are unavailable");
      }
      return response.result;
    };
    if (!window.__TAURI__) {
      try { return resultOf(await browserBatch(request)); } catch {}
    }
    return resultOf(await call("batch", { request }));
  }
  function invalidateView() {
    if (current?.steps) {
      current.sequence = null;
      for (const step of Object.values(current.steps)) step.disabled = true;
    }
    return ++generation;
  }
  async function refreshSequence(active) {
    if (!active?.steps || shownGeneration !== generation || !shown.has(active.item.id)) return;
    const mark = generation;
    const visible = Array.from(shown.values(), ({ id, kind, series }) => ({ id, kind, series }));
    const sequence = active.sequence = deviceBatch({ version: 1, generation: mark,
      op: "device_sequence", visible, current: active.item.id }).catch(() => null);
    const result = await sequence;
    if (current !== active || active.sequence !== sequence || mark !== generation || !root.isConnected) return;
    for (const [direction, step] of Object.entries(active.steps)) step.disabled = !shown.has(result?.[direction]);
  }
  async function go(active, direction) {
    const mark = generation, sequence = active.sequence;
    if (!sequence) return;
    const result = await sequence;
    if (current !== active || active.sequence !== sequence || mark !== generation || !root.isConnected) return;
    const item = shown.get(result?.[direction]);
    if (item) void open(item);
  }
  function arrows(event) {
    if (current?.media?.tagName !== "IMG" || !["ArrowLeft", "ArrowRight"].includes(event.key)
        || event.target?.matches?.("input, select, textarea")) return;
    const direction = event.key === "ArrowLeft" ? "previous" : "next";
    if (current.steps[direction].disabled) return;
    event.preventDefault();
    void go(current, direction);
  }
  document.addEventListener("keydown", arrows);

  async function loadFolders() {
    const mark = ++folderRequest;
    const list = await call("list", {});
    if (disposed || mark !== folderRequest) return;
    folders.replaceChildren(new Option("All folders", ""), ...list.map(f => new Option(f.label, f.id)));
    if (activeFolder && !list.some(folder => folder.id === activeFolder)) {
      close();
      activeFolder = "";
      cache = null;
    }
    folders.value = activeFolder;
    await loadItems();
  }

  function close() {
    const media = current?.media;
    current?.save?.();
    current = null;
    if (media) media.onerror = null;
    if (media instanceof HTMLMediaElement) {
      media.onpause = media.onended = media.onloadedmetadata = null;
      media.pause();
      media.removeAttribute("src");
      media.load();
    }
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
            const path = await findPoster(item.series || item.title, !!item.series, token, job.signal);
            if (job.signal.aborted) return;
            paths.set(key, path);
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
    if (!current) return;
    event.preventDefault();
    const dismiss = player.querySelector(".device-close");
    if (dismiss) dismiss.click();
    else close();
  }
  document.addEventListener("nerdflix-device-back", backToGallery);

  async function open(item) {
    const mark = generation;
    if (disposed || shownGeneration !== mark || shown.get(item.id) !== item) return;
    close();
    const active = current = { item };
    try {
      const url = await call("url", { id: item.id });
      if (current !== active || !root.isConnected) return;
      if (mark !== generation) {
        close();
        return;
      }
      const media = active.media = element(item.kind === "photo" ? "img" : item.kind === "audio" ? "audio" : "video");
      const isCurrent = () => current === active && root.isConnected;
      media.onerror = () => {
        if (isCurrent()) notice.textContent = "This file could not be opened.";
      };
      if (media instanceof HTMLMediaElement) {
        media.controls = true;
        const key = resumeKey(item.id);
        media.onloadedmetadata = () => {
          if (!isCurrent()) return;
          let position = 0;
          try { position = Number(localStorage.getItem(key)); } catch {}
          if (Number.isFinite(position) && position > 0 && position < media.duration - 10) media.currentTime = position;
          void media.play().catch(() => {});
        };
        const save = active.save = () => { try {
          if (media.ended) { localStorage.removeItem(key); localStorage.setItem(seenKey(item.id), "1"); }
          else if (media.currentTime > 0) localStorage.setItem(key, String(media.currentTime));
        } catch {} relabel(item); };
        media.onpause = () => { if (isCurrent()) save(); };
        media.onended = () => {
          if (!isCurrent()) return;
          save();
          void go(active, "autoplay");
        };
      } else media.alt = item.title;
      const dismiss = button("Close", () => {
        if (!isCurrent()) return;
        close();
        (openers.get(item.id) || filter).focus();
      });
      dismiss.className = "device-close";
      active.steps = { previous: button("Previous", () => go(active, "previous")),
        next: button("Next", () => go(active, "next")) };
      for (const step of Object.values(active.steps)) step.disabled = true;
      player.replaceChildren(element("h2", name(item)), dismiss, ...Object.values(active.steps), media);
      if (item.kind === "video") player.append(posterControls(item));
      media.src = url;
      void refreshSequence(active);
      dismiss.focus({ preventScroll: true });
      player.scrollIntoView({ block: "nearest" });
    } catch (error) {
      if (current === active) {
        close();
        if (mark === generation && root.isConnected) notice.textContent = error.message;
      }
    }
  }

  async function loadItems(reload = true) {
    if (disposed) return;
    const mark = invalidateView();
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
      const result = await deviceBatch(request);
      if (mark !== generation) return;
      if (!Array.isArray(result)) throw Error("Device library rules are unavailable");
      const ids = new Set(cache.map(file => file.id));
      const content = document.createDocumentFragment();
      shown = new Map(result.filter(item => ids.has(item.id)).map(item => [item.id, item]));
      shownGeneration = mark;
      openers.clear();
      let section = "";
      for (const item of shown.values()) {
        const heading = item.series ? item.series + " · Season " + item.season : "";
        if (heading !== section) content.append(element("h2", heading || "Other"));
        section = heading;
        const node = button("", () => open(item));
        node.append(element("span", name(item) + status(item)));
        openers.set(item.id, node);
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
      void refreshSequence(current);
      if (automatic.checked) void enrich(queue, progress);
      notice.textContent = shown.size ? "" : "No media in this view.";
    } catch (error) {
      if (mark === generation) notice.textContent = error.message;
    }
  }

  async function mutate(method, args) {
    if (actions.inert) return;
    invalidateView();
    clearTimeout(timer);
    stopPosters();
    actions.inert = true;
    notice.textContent = method === "scan" ? "Scanning selected folders…" : "";
    try {
      const value = await call(method, args);
      if (disposed) return;
      if (method === "add" && typeof value?.id === "string") {
        close();
        activeFolder = value.id;
      }
      cache = null;
      await loadFolders();
    } catch (error) {
      if (!disposed) {
        await loadItems();
        if (!disposed) notice.textContent = error.message;
      }
    } finally {
      actions.inert = false;
    }
  }

  folders.onchange = () => { close(); cache = null; activeFolder = folders.value; loadItems(); };
  type.onchange = () => loadItems(false);
  filter.oninput = () => {
    invalidateView();
    stopPosters();
    queue = new Map();
    clearTimeout(timer);
    timer = setTimeout(() => loadItems(false), 200);
  };
  actions.append(folders, type, filter, button("Add folder", () => mutate("add", {})),
    button("Scan", () => mutate("scan", { folder: activeFolder })),
    button("Remove folder", () => {
      if (activeFolder && confirm("Remove this folder from the device library?")) {
        close();
        mutate("remove", { folder: activeFolder });
      }
    }));
  root.append(actions, posters, player, gallery);
  loadFolders().catch(error => { if (!disposed) notice.textContent = error.message; });
  return () => {
    document.removeEventListener("nerdflix-device-back", backToGallery);
    document.removeEventListener("keydown", arrows);
    disposed = true;
    invalidateView();
    clearTimeout(timer);
    automatic.checked = false;
    credential.value = "";
    stopPosters();
    close();
  };
}
