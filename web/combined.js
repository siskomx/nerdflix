// Shared by the web app and the trusted Tauri setup window. Source objects own
// transport, authentication and navigation. Bare media IDs are never global.
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}
function button(text, action) {
  const b = el("button", "", text);
  b.type = "button";
  b.onclick = action;
  return b;
}

const headings = { resume: "Continue watching", recent: "Recently added", movies: "Movies", shows: "Shows", saved: "Watchlist", results: "Search results" };
const sections = { home: ["resume", "recent", "movies", "shows"], resume: ["resume"], watchlist: ["saved"], search: ["results"] };
const refKey = ({ owner, kind, id }) => JSON.stringify([owner.serverId, owner.profileId, owner.session, kind, id]);
const groupKey = ({ owner, kind, id }, item) => {
  if (kind === "movie" && item.tmdbId) return JSON.stringify([kind, item.tmdbId]);
  if (kind === "episode" && item.tmdbId && item.season != null && item.episode != null) {
    return JSON.stringify([kind, item.tmdbId, item.season, item.episode]);
  }
  return JSON.stringify(["source", owner.serverId, owner.profileId, kind, id]);
};
const positive = value => Number.isSafeInteger(value) && value > 0;
const ordinal = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? value : null;

function descriptor(item) {
  if (typeof item?.title !== "string") return null;
  const { type: kind, progress } = item;
  const id = kind === "show" ?
    (typeof item.key === "string" && item.key.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(item.key) &&
      new TextEncoder().encode(item.key).length <= 1024 ? item.key : null) :
    (["movie", "episode", "track"].includes(kind) && positive(item.id) ? String(item.id) : null);
  if (!id) return null;
  return {
    kind, id, tmdbId: positive(item.tmdbId) ? String(item.tmdbId) : null,
    season: ordinal(item.season), episode: ordinal(item.episode), watchlist: !!item.watchlist,
    progress: Number.isFinite(progress?.pos) && progress.pos >= 0 &&
        Number.isFinite(progress.duration) && progress.duration >= 0 ?
      { pos: progress.pos, duration: progress.duration, watched: !!progress.watched, resumable: !!progress.resumable } : null,
  };
}

function fallbackBatch(request) {
  const visible = new Set();
  const rows = sections[request.mode].map(section => {
    const groups = new Map(), seen = new Set();
    for (const { owner, rows } of request.sources) for (const item of rows[section] || []) {
      const reference = { owner, kind: item.kind, id: item.id }, own = refKey(reference);
      if (seen.has(own)) continue;
      seen.add(own);
      if (section === "resume" && item.progress?.watched) continue;
      visible.add(own);
      const key = groupKey(reference, item);
      if (!groups.has(key)) groups.set(key, { key, variants: [], selected: request.selections[key] || reference });
      groups.get(key).variants.push({ reference, watchlist: section === "saved" || item.watchlist, progress: item.progress });
    }
    for (const group of groups.values()) {
      if (!group.variants.some(v => refKey(v.reference) === refKey(group.selected))) group.selected = null;
    }
    return { section, groups: [...groups.values()] };
  });
  if (request.action && (request.action.reference.kind === "show" || !visible.has(refKey(request.action.reference)))) {
    return { error: "stale_action" };
  }
  return { version: 1, generation: request.generation, rows, action: request.action };
}

export function combinedView(root, sources, controls, { batch, engine, state = {} } = {}) {
  root.classList.add("nf-all");
  const top = el("div", "nf-top");
  const input = el("input");
  input.type = "search";
  input.maxLength = 200;
  input.placeholder = "Search all libraries";
  input.setAttribute("aria-label", input.placeholder);
  const tabs = el("div", "nf-tabs");
  const status = el("div", "nf-sources");
  const content = el("div", "nf-content");
  const notice = el("p", "nf-notice");
  notice.setAttribute("role", "status");
  const entries = state.entries ??= new Map();
  const pending = new Set(), invalidated = new Set();
  let invalidationTimer, restorePage = state.pageOffset;
  const railOffsets = state.railOffsets ??= new Map();
  const selections = state.selections ??= Object.create(null);
  let mode = state.mode || "home", query = state.query || "", timer, disposed = false, generation = 0;
  input.value = query;
  const tabsByMode = new Map();
  function switchTo(next, term = "") {
    mode = state.mode = next;
    query = state.query = term;
    input.value = term;
    clearTimeout(timer);
    for (const entry of entries.values()) entry.load?.abort();
    entries.clear();
    content.replaceChildren();
    railOffsets.clear();
    restorePage = null;
    loadSources(sources);
  }
  for (const [id, title] of [["home","Home"], ["resume","Continue watching"], ["watchlist","Watchlist"]]) {
    const tab = button(title, () => switchTo(id));
    tabsByMode.set(id, tab);
    tabs.append(tab);
  }
  const search = () => {
    const term = input.value.trim().slice(0, 200);
    switchTo(term ? "search" : "home", term);
  };
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(search, 350); };
  input.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); search(); } };
  top.append(el("h1", "", "All libraries"), input, button("Refresh", () => loadSources(sources)));
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "Library views");
  const tools = el("div", "nf-tools");
  tools.append(tabs, controls);
  root.replaceChildren(top, tools, status, notice, content);

  function snapshot(current) {
    const cards = new Map();
    const ready = sources.flatMap(source => {
      const entry = entries.get(source.id);
      if (!entry?.data) return [];
      const owner = entry.owner;
      const rows = {};
      for (const section of sections[mode]) {
        rows[section] = [];
        const local = new Map();
        cards.set(section, (cards.get(section) || new Map()));
        for (const item of Array.isArray(entry.data[section]) ? entry.data[section] : []) {
          const info = descriptor(item);
          if (!info) continue;
          const reference = { owner, kind: info.kind, id: info.id }, key = refKey(reference);
          if (local.has(key)) continue;
          rows[section].push(info);
          local.set(key, true);
          cards.get(section).set(key, { source, entry, item });
        }
      }
      return [{ owner, rows }];
    });
    return { cards, request: { version: 1, generation: current, mode, query, sources: ready, selections } };
  }

  async function run(request) {
    if (batch) {
      try {
        const result = await batch(request);
        if (result?.error || (result?.version === 1 && result.generation === request.generation)) {
          return { result, engine };
        }
      } catch {}
    }
    return { result: fallbackBatch(request), engine: "javascript" };
  }

  function card(group, variants) {
    const wrap = el("article", "nf-title");
    wrap.dataset.group = group.key;
    const open = button("", () => act("open"));
    open.className = "nf-open";
    const picker = el("select");
    const save = button("", () => act("save"));
    let selected;
    const prompt = new Option("Choose a source", "");
    prompt.disabled = true;
    async function act(op) {
      if (!selected || disposed) return;
      const { source, entry, item, reference, watchlist } = selected;
      const key = refKey(reference);
      const currentOwner = () => {
        const latest = entries.get(source.id);
        return !disposed && sources.includes(source) && latest?.owner === entry.owner && !!latest.data;
      };
      if (!currentOwner() || pending.has(key)) return;
      pending.add(key);
      updateButtons();
      notice.textContent = "";
      const saved = !watchlist;
      try {
        if (op === "save") {
          const current = generation;
          const { request } = snapshot(current);
          const { result } = await run({ ...request, action: { reference, saved } });
          if (!currentOwner() || current !== generation || !wrap.isConnected) return;
          if (!result.action || refKey(result.action.reference) !== key || result.action.saved !== saved) {
            throw Error("Choose a current source first");
          }
        }
        const target = item.type === "show" ? { key: item.key } : { id: item.id };
        const returning = op === "open" ? { id: source.id, session: source.session } : null;
        if (returning) state.returnSource = returning;
        const result = await source.call({ op, ...target, saved, ownerProfile: reference.owner.profileId }).catch(error => ({
          error: error.message,
        }));
        if (result.error && state.returnSource === returning) delete state.returnSource;
        if (!currentOwner()) return;
        if (result.error) throw Error(result.error);
        if (op === "save") {
          const latest = entries.get(source.id);
          for (const rows of Object.values(latest.data)) {
            if (!Array.isArray(rows)) continue;
            for (const other of rows) if (other.type === item.type && other.id === item.id) other.watchlist = saved;
          }
          if (!saved && Array.isArray(latest.data.saved)) {
            latest.data.saved = latest.data.saved.filter(i => i.type !== item.type || i.id !== item.id);
          }
          notice.textContent = (saved ? "Added to " : "Removed from ") + source.label + " watchlist.";
          if (latest.load && !latest.done) invalidate(source);
        }
      } catch (error) {
        if (currentOwner()) notice.textContent = source.label + " · " + error.message;
      } finally {
        pending.delete(key);
        if (op === "save" && currentOwner()) render();
        else updateButtons();
      }
    }
    function updateButtons() {
      picker.disabled = !!selected && pending.has(refKey(selected.reference));
      open.disabled = save.disabled = !selected || picker.disabled;
    }
    function choose(index) {
      selected = variants[index];
      const { source, item, progress, watchlist } = selected || variants[0];
      const poster = el("div", "nf-poster", item.title);
      if (typeof item.poster === "string" && /^\/?[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(item.poster)) {
        const img = el("img");
        img.loading = "lazy"; img.referrerPolicy = "no-referrer"; img.alt = "";
        img.onerror = () => img.remove();
        img.src = source.origin + "/api/img/w342/" + item.poster.replace(/^\//,"");
        poster.append(img);
      }
      const facts = [item.year, item.type === "episode" && item.season != null && item.episode != null && `S${item.season} E${item.episode}`,
        item.artist, item.resolution, selected && progress?.resumable && Math.floor(progress.pos / 60) + " min in"];
      open.replaceChildren(poster, el("strong", "", item.title), el("small", "", facts.filter(Boolean).join(" · ")));
      open.setAttribute("aria-label", selected ? "Open " + item.title + " on " + source.label : "Choose a source for " + item.title);
      save.hidden = !selected || item.type === "show";
      save.textContent = watchlist ? "− Watchlist" : "+ Watchlist";
      save.setAttribute("aria-pressed", String(!!watchlist));
      updateButtons();
    }
    wrap.append(open);
    const index = group.selected ? variants.findIndex(v => refKey(v.reference) === refKey(group.selected)) : -1;
    if (variants.length > 1 || index < 0) {
      picker.setAttribute("aria-label", "Choose source for " + variants[0].item.title);
      if (index < 0) picker.add(prompt);
      variants.forEach(({ source, item }, i) => picker.add(new Option(source.label + (item.resolution ? " · " + item.resolution : ""), i)));
      picker.value = index < 0 ? "" : String(index);
      picker.onchange = () => {
        const next = Number(picker.value);
        selections[group.key] = variants[next].reference;
        prompt.remove();
        choose(next);
      };
      wrap.append(picker);
    } else wrap.append(el("span", "nf-origin", variants[0].source.label));
    wrap.append(save);
    choose(index);
    return wrap;
  }

  async function render() {
    if (disposed) return;
    const current = ++generation;
    tabsByMode.forEach((b, id) => b.setAttribute("aria-pressed", String(mode === id)));
    status.replaceChildren();
    for (const source of sources) {
      const entry = entries.get(source.id);
      const chip = el("div", "nf-source");
      const label = el("span", "", source.label + " · " + (entry?.error || entry?.profile || (entry?.data ? "Online" : "Loading…")));
      label.title = source.origin;
      chip.append(label);
      if (entry?.error) {
        chip.dataset.status = "error";
        chip.append(button("Retry", () => loadSources([source])));
      }
      if (source.remove) chip.append(button("Disconnect", () => {
        source.remove();
        reconcile();
      }));
      status.append(chip);
    }
    const { request, cards } = snapshot(current);
    const { result, engine: used } = await run(request);
    if (disposed || current !== generation) return;
    root.dataset.libraryEngine = used;
    const next = document.createDocumentFragment();
    saveRailOffsets();
    const focused = document.activeElement;
    const focusedCard = focused?.closest(".nf-title");
    const focusSection = focusedCard?.closest(".nf-grid")?.dataset.section;
    const focusControl = focused?.matches("select") ? "select" : focused?.matches(".nf-open") ? ".nf-open" : "button[aria-pressed]";
    const rails = [];
    for (const row of result.rows || []) {
      const groups = row.groups.flatMap(group => {
        const variants = group.variants.map(variant => {
          const local = cards.get(row.section)?.get(refKey(variant.reference));
          return local && { ...local, ...variant };
        });
        return variants.length && variants.every(Boolean) ? [card(group, variants)] : [];
      });
      if (!groups.length) continue;
      const grid = el("div", "nf-grid");
      grid.dataset.section = row.section;
      if (mode === "home") grid.classList.add("nf-rail");
      grid.append(...groups);
      next.append(el("h2", "", headings[row.section]), grid);
      rails.push(grid);
    }
    if (!next.childElementCount) {
      const waiting = sources.some(s => !entries.get(s.id)?.done);
      next.append(el("p", "nf-empty", result.error ? "Library results could not be processed." :
        waiting ? "Loading libraries…" : request.sources.length ? "No titles here yet." :
          sources.length ? "No libraries available. Check the sources above." : "Choose a library to begin."));
    }
    content.replaceChildren(next);
    for (const grid of rails) {
      grid.scrollLeft = railOffsets.get(grid.dataset.section) || 0;
      if (focusSection === grid.dataset.section && focusedCard) {
        const match = [...grid.children].find(card => card.dataset.group === focusedCard.dataset.group);
        match?.querySelector(focusControl)?.focus({ preventScroll: true });
      }
    }
    if (restorePage != null && request.sources.length) {
      const offset = restorePage;
      requestAnimationFrame(() => {
        if (root.isConnected && !disposed && current === generation) {
          window.scrollTo(0, offset);
          restorePage = null;
        }
      });
    }
  }

  function saveRailOffsets() {
    for (const grid of content.querySelectorAll(".nf-grid")) railOffsets.set(grid.dataset.section, grid.scrollLeft);
  }

  function reconcile() {
    for (const [id, entry] of entries) if (!sources.includes(entry.source)) {
      entry.load?.abort();
      entries.delete(id);
    }
    render();
  }

  function invalidate(source) {
    if (disposed || !sources.includes(source)) return;
    invalidated.add(source);
    if (!invalidationTimer) invalidationTimer = setTimeout(() => {
      invalidationTimer = null;
      const selection = [...invalidated];
      invalidated.clear();
      loadSources(selection);
    }, 120);
  }

  function returnedSource() {
    const owner = state.returnSource;
    delete state.returnSource;
    return owner && sources.find(s => s.id === owner.id && s.session === owner.session);
  }

  function loadSources(selection) {
    if (disposed) return;
    for (const source of selection) {
      if (!sources.includes(source)) continue;
      const previous = entries.get(source.id);
      previous?.load?.abort();
      const load = new AbortController();
      const entry = { ...previous, source, load, error: null, done: false };
      entries.set(source.id, entry);
      const request = { op: mode === "resume" ? "home" : mode, query };
      Promise.resolve().then(() => {
        if (!load.signal.aborted) return source.call(request, load.signal);
      }).then(result => {
        if (disposed || load.signal.aborted || entries.get(source.id) !== entry) return;
        const profileId = result?.profileId;
        if (result?.data && typeof profileId === "string" && /^[0-9]+$/.test(profileId)) {
          if (entry.owner && entry.owner.profileId !== profileId) {
            entry.data = null;
            entry.error = "Profile changed";
          } else {
            entry.owner ??= { serverId: source.coreId ?? source.id, profileId, session: source.session };
            entry.data = result.data;
            entry.profile = result.profile;
          }
        } else {
          entry.data = null;
          entry.error = result?.error || "Unavailable";
        }
      }).catch(() => {
        if (!load.signal.aborted) {
          entry.data = null;
          entry.error = "Offline";
        }
      }).finally(() => {
        entry.done = true;
        if (!load.signal.aborted && entries.get(source.id) === entry) render();
      });
    }
    reconcile();
  }
  const returning = returnedSource();
  loadSources(sources.filter(source => {
    const entry = entries.get(source.id);
    return source === returning || entry?.source !== source || !entry.done || entry.load?.signal.aborted;
  }));
  return {
    refresh(only) { loadSources(only ? [only] : sources); },
    reconcile, invalidate,
    refreshReturned() {
      const source = returnedSource();
      if (source) invalidate(source);
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(invalidationTimer);
      saveRailOffsets();
      if (root.isConnected) state.pageOffset = window.scrollY;
      for (const entry of entries.values()) if (!entry.done) entry.load?.abort();
    },
  };
}
