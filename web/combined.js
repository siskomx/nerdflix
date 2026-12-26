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

const headings = { resume: "Continue Watching", recent: "Recently added", movies: "Movies", shows: "Series", saved: "Watchlist", results: "Search results" };
const sections = { home: ["resume", "recent", "movies", "shows"], resume: ["resume"], watchlist: ["saved"], search: ["results"] };
const refKey = ({ owner, kind, id }) => JSON.stringify([owner.serverId, owner.profileId, owner.session, kind, id]);
const groupKey = ({ owner, kind, id }, item) => {
  if (["movie", "show"].includes(kind) && item.tmdbId) return JSON.stringify([kind, item.tmdbId]);
  if (kind === "episode" && item.tmdbId && item.season != null && item.episode != null) {
    return JSON.stringify([kind, item.tmdbId, item.season, item.episode]);
  }
  return JSON.stringify(["source", owner.serverId, owner.profileId, kind, id]);
};
// Views whose rows come from another view of the shared engine.
const engineModes = { movies: "home", shows: "home", show: "search" };
const pageSize = 120;
const older = (a, b) => a.localeCompare(b, "en", { numeric: true }) < 0;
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

export function combinedView(root, sources, controls, { batch, engine, state = {}, browse } = {}) {
  root.classList.add("nf-all");
  if (browse) root.classList.add("nf-browse");
  const top = el("div", "nf-top");
  const warnings = el("div", "nf-warnings");
  const input = el("input");
  input.type = "search";
  input.maxLength = 200;
  input.placeholder = browse ? "Search your libraries" : "Search all libraries";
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
  let mode = state.mode || "home", query = state.query || "", timer, disposed = false, generation = 0, limit = pageSize;
  let sourceId = state.sourceId;
  const sourceTabs = new Map();
  input.value = mode === "search" ? query : "";
  const tabsByMode = new Map();
  function switchTo(next, term = "") {
    if (!sections[next] && !["movies", "shows", "show"].includes(next)) return;
    mode = state.mode = next;
    limit = pageSize;
    query = state.query = term;
    input.value = next === "search" ? term : "";
    clearTimeout(timer);
    for (const entry of entries.values()) entry.load?.abort();
    entries.clear();
    content.replaceChildren();
    railOffsets.clear();
    restorePage = null;
    loadSources(sources);
  }
  for (const [id, title] of browse ? [["home", "All libraries"], ["watchlist", "Watchlist"]] :
    [["home", "Home"], ["resume", "Continue watching"], ["watchlist", "Watchlist"]]) {
    const tab = button(title, () => {
      if (browse) sourceId = state.sourceId = undefined;
      switchTo(id);
    });
    tabsByMode.set(id, tab);
    tabs.append(tab);
  }
  const search = () => {
    const term = input.value.trim().slice(0, 200);
    switchTo(term ? "search" : "home", term);
  };
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(search, 350); };
  input.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); search(); } };
  const heading = el("h1", "", browse ? "My Library" : "All libraries");
  const refresh = button("Refresh", () => loadSources(sources));
  if (browse) top.append(input, controls, heading);
  else top.append(heading, input, refresh);
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "Library views");
  const tools = el("div", "nf-tools");
  const device = browse?.deviceAction ? button("This PC", browse.deviceAction) : null;
  if (browse) {
    tools.append(tabs);
    const management = el("details", "nf-management");
    management.append(el("summary", "", "Manage sources"), status, refresh);
    root.replaceChildren(top, tools, warnings, notice, content, management);
  } else {
    tools.append(tabs, controls);
    root.replaceChildren(top, tools, status, warnings, notice, content);
  }

  function snapshot(current) {
    const batchMode = engineModes[mode] || mode;
    const cards = new Map();
    const ready = sources.flatMap(source => {
      if (browse && sourceId != null && source.id !== sourceId) return [];
      const entry = entries.get(source.id);
      if (!entry?.data) return [];
      const owner = entry.owner;
      const rows = {};
      for (const section of sections[batchMode]) {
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
    const scopedSelections = sourceId == null ? selections : Object.fromEntries(
      Object.entries(selections).filter(([, ref]) => ready.some(source => source.owner.serverId === ref.owner.serverId)));
    return { cards, request: { version: 1, generation: current, mode: batchMode, query, sources: ready, selections: scopedSelections } };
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

  /** Saves the original file of a title from one library in another one that this person manages. */
  function copyDialog({ source, item, reference }, targets) {
    const dialog = el("dialog", "nf-copy");
    const picker = el("select");
    picker.setAttribute("aria-label", "Save to");
    const message = el("p", "", "Finding your libraries…");
    message.setAttribute("role", "status");
    let ticket, trust = false;
    const save = button("Save a copy", async () => {
      const [target, library] = choices[picker.value];
      save.disabled = true;
      message.textContent = "Starting…";
      try {
        const step = async (from, request) => {
          const { data, error } = await from.call(request);
          if (error || !data) throw Error(error || "Unavailable");
          return data;
        };
        ticket ??= await step(source, { op: "copy", id: item.id, ownerProfile: reference.owner.profileId });
        const result = await step(target, { op: "copyTo", url: source.origin + ticket.url, name: ticket.name, library: library.id, trust });
        if (result.trust) {
          trust = true;
          save.textContent = "Allow and save";
          message.textContent = `${target.label} has not copied from ${result.trust} before. Allow it only if you trust that server.`;
          return;
        }
        notice.textContent = `Copying “${item.title}” to ${target.label}. Follow it there under Video, Add-ons.`;
        browse?.copied?.();
        dialog.close();
      } catch (error) {
        message.textContent = error.message || "Unavailable";
      } finally {
        save.disabled = false;
      }
    });
    save.disabled = true;
    const choices = [];
    dialog.append(el("h2", "", "Save a copy"), el("p", "", `${item.title} · ${source.label}`), picker, message);
    const actions = el("div", "nf-controls");
    actions.append(save, button("Cancel", () => dialog.close()));
    dialog.append(actions);
    dialog.onclose = () => dialog.remove();
    picker.onchange = () => { trust = false; save.textContent = "Save a copy"; message.textContent = ""; };
    root.append(dialog);
    dialog.showModal();
    Promise.all(targets.map(target => target.call({ op: "copyTargets" }).then(({ data }) => {
      for (const library of data?.libraries || []) {
        picker.add(new Option(target.label + " · " + library.name, choices.push([target, library]) - 1));
      }
    }).catch(() => {}))).then(() => {
      save.disabled = !choices.length;
      message.textContent = choices.length ? "" : "Add a library folder on your server first.";
    });
  }

  function card(group, variants, section) {
    const wrap = el("article", "nf-title");
    wrap.dataset.group = group.key;
    const merged = variants.length > 1 && variants[0].item.type === "show";
    const action = () => {
      const declared = selected?.item.presentation?.action;
      if (mode === "show" && browse?.resumePlayback && selected) return selected.progress?.resumable ? "resume" : "play";
      if (section !== "resume" || !browse?.resumePlayback || !selected) return "details";
      return declared || (selected.progress?.resumable ? "resume" : selected.item.nextUp ? "next" : "details");
    };
    const open = button("", () => merged ? openShow(variants) : act(action() === "details" ? "open" : "play"));
    open.className = "nf-open";
    const picker = el("select");
    const save = button("", () => act("save"));
    // Only to a library that does not have this title yet.
    const copyTargets = () => selected && entries.get(selected.source.id)?.canCopy ?
      sources.filter(s => entries.get(s.id)?.canSave && !variants.some(v => v.source === s)) : [];
    const copy = button("", () => selected.item.type === "show" ? openShow(variants) : copyDialog(selected, copyTargets()));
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
        const result = await source.call({ op, ...target, saved, action: action(), ownerProfile: reference.owner.profileId }).catch(error => ({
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
      save.disabled = !selected || picker.disabled;
      open.disabled = !merged && save.disabled;
    }
    function choose(index) {
      selected = variants[index];
      const { source, item, progress, watchlist } = selected || variants[0];
      const poster = el("div", "nf-poster", item.title);
      const landscape = browse && section === "resume";
      const art = (landscape && item.backdrop) || item.poster;
      if (typeof art === "string" && /^\/?[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(art)) {
        const img = el("img");
        img.loading = "lazy"; img.referrerPolicy = "no-referrer"; img.alt = "";
        img.onerror = () => img.remove();
        img.src = source.origin + "/api/img/" + (landscape && item.backdrop ? "w780/" : "w342/") + art.replace(/^\//,"");
        poster.append(img);
      }
      const episode = item.type === "episode" && item.season != null && item.episode != null && `S${item.season} E${item.episode}`;
      const hasDuration = progress?.resumable && progress.duration > progress.pos;
      const remaining = item.presentation?.remainingMinutes ?? (hasDuration ? Math.ceil((progress.duration - progress.pos) / 60) : null);
      const percent = item.presentation?.progressPercent ?? (hasDuration ? Math.min(99, Math.max(1, 100 * progress.pos / progress.duration)) : null);
      if (landscape && Number.isFinite(percent)) {
        const bar = el("span", "nf-progress");
        const fill = el("i");
        fill.style.width = percent + "%";
        bar.append(fill);
        poster.append(bar);
      }
      const facts = landscape ? [episode, remaining != null ? remaining + " min left" : item.nextUp && "Up next"] :
        [item.year, episode, item.artist, item.resolution];
      open.replaceChildren(poster, el("strong", "", item.title), el("small", "", facts.filter(Boolean).join(" · ")));
      const verb = { resume: "Resume", play: "Play", next: "Play next episode", details: "Open" }[action()] || "Open";
      open.setAttribute("aria-label", merged ? "Open " + item.title + " from all libraries" : selected ? verb + " " + item.title + " on " + source.label : "Choose a source for " + item.title);
      save.hidden = !selected || item.type === "show";
      save.textContent = watchlist ? "− Watchlist" : "+ Watchlist";
      save.setAttribute("aria-pressed", String(!!watchlist));
      copy.hidden = !copyTargets().length || item.type === "track";
      copy.textContent = item.type === "show" ? "Save episodes" : "Save a copy";
      updateButtons();
    }
    wrap.append(open);
    const index = group.selected ? variants.findIndex(v => refKey(v.reference) === refKey(group.selected)) : -1;
    if (merged) {
      wrap.append(el("span", "nf-origin", [...new Set(variants.map(v => v.source.label))].join(" · ")));
    } else if (variants.length > 1 || index < 0) {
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
    } else if (!browse) wrap.append(el("span", "nf-origin", variants[0].source.label));
    if (browse && variants[0].item.type !== "show") {
      const menu = el("details", "nf-card-actions");
      const trigger = el("summary", "", "···");
      trigger.setAttribute("aria-label", "More actions for " + variants[0].item.title);
      menu.append(trigger, save, copy);
      wrap.append(menu);
    } else wrap.append(save, copy);
    choose(index);
    return wrap;
  }

  function openShow(variants) {
    state.show = { title: variants[0].item.title, keys: Object.create(null) };
    for (const { source, item } of variants) (state.show.keys[source.id] ??= []).push(item.key);
    switchTo("show", state.show.title);
    window.scrollTo(0, 0);
  }

  // A library that is offline or behind is otherwise only visible as missing titles.
  function renderWarnings() {
    const list = [];
    const versions = sources.map(s => entries.get(s.id)?.version).filter(v => typeof v === "string");
    const newest = versions.reduce((a, b) => older(a, b) ? b : a, "");
    for (const source of sources) {
      const entry = entries.get(source.id);
      if (entry?.error) {
        const line = el("p", "nf-warning", source.label + " is not available" + (["Unavailable", "Offline"].includes(entry.error) ? "" : " (" + entry.error + ")") + ". Its titles are missing here.");
        line.append(button("Retry", () => loadSources([source])));
        list.push(line);
      } else if (typeof entry?.version === "string" && older(entry.version, newest)) {
        list.push(el("p", "nf-warning", source.label + " runs an older Nerdflix version" + (entry.version ? " (" + entry.version + ")" : "") +
          ". Update it to " + newest + " so that everything works together."));
      }
    }
    warnings.replaceChildren(...list);
  }

  async function render() {
    if (disposed) return;
    const current = ++generation;
    tabsByMode.forEach((b, id) => b.setAttribute("aria-pressed", String(mode === id && sourceId == null)));
    if (browse) {
      for (const [id, tab] of sourceTabs) if (!sources.some(source => source.id === id)) {
        tab.remove();
        sourceTabs.delete(id);
      }
      for (const source of sources) {
        if (!sourceTabs.has(source.id)) {
          const tab = button(source.label, () => {
            sourceId = state.sourceId = source.id;
            switchTo("home");
          });
          sourceTabs.set(source.id, tab);
          tabs.insertBefore(tab, tabsByMode.get("watchlist"));
        }
        sourceTabs.get(source.id).setAttribute("aria-pressed", String(mode === "home" && source.id === sourceId));
      }
      if (device && !device.isConnected && device.parentElement !== tabs) tabs.insertBefore(device, tabsByMode.get("watchlist"));
      heading.textContent = ({ movies: "Movies", shows: "Series", resume: "Continue Watching", show: state.show?.title })[mode] || "My Library";
    }
    renderWarnings();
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
      if (["movies", "shows"].includes(mode) && row.section !== mode) continue;
      const first = group => cards.get(row.section)?.get(refKey(group.variants[0].reference))?.item;
      if (["movies", "shows"].includes(mode)) {
        row.groups.sort((a, b) => String(first(a)?.title).localeCompare(String(first(b)?.title), undefined, { numeric: true }));
      } else if (mode === "show") {
        row.groups.sort((a, b) => first(a)?.season - first(b)?.season || first(a)?.episode - first(b)?.episode);
      }
      const seasons = new Map();
      const groups = row.groups.slice(0, limit).flatMap(group => {
        const variants = group.variants.map(variant => {
          const local = cards.get(row.section)?.get(refKey(variant.reference));
          return local && { ...local, ...variant };
        });
        if (!variants.length || !variants.every(Boolean)) return [];
        const made = card(group, variants, row.section);
        if (mode === "show") seasons.set(made, variants[0].item.season);
        return [made];
      });
      if (!groups.length) continue;
      if (mode === "show") {
        for (const season of new Set(seasons.values())) {
          const grid = el("div", "nf-grid");
          grid.dataset.section = "season-" + season;
          grid.append(...groups.filter(made => seasons.get(made) === season));
          next.append(el("h2", "", season == null ? "Episodes" : season === 0 ? "Specials" : "Season " + season), grid);
        }
      }
      const more = row.groups.length > limit ? button("Show more (" + (row.groups.length - limit) + ")", () => { limit += pageSize; render(); }) : null;
      if (mode === "show") { if (more) next.append(more); continue; }
      const grid = el("div", "nf-grid");
      grid.dataset.section = row.section;
      if (mode === "home") grid.classList.add("nf-rail");
      grid.append(...groups);
      const heading = el("h2", "", headings[row.section]);
      const all = row.section === "resume" ? groups.length > 4 : ["movies", "shows"].includes(row.section);
      if (browse && mode === "home" && all) {
        const railHead = el("div", "nf-rail-head");
        railHead.append(heading, button("See all", () => switchTo(row.section)));
        next.append(railHead, grid);
      } else next.append(heading, grid);
      if (more) next.append(more);
      rails.push(grid);
    }
    if (!next.childElementCount) {
      const waiting = sources.some(s => !entries.get(s.id)?.done);
      next.append(el("p", "nf-empty", result.error ? "Library results could not be processed." :
        waiting ? "Loading libraries…" : request.sources.length ? "No titles here yet." :
          sources.length ? "No libraries available. Check your connected sources." : "Choose a library to begin."));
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
    if (sourceId != null && !sources.some(source => source.id === sourceId)) sourceId = state.sourceId = undefined;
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
      const request = mode === "show" ? { op: "episodes", keys: state.show?.keys[source.id] || [] } :
        { op: mode === "resume" ? "home" : mode, query };
      Promise.resolve().then(() => {
        if (!load.signal.aborted) return source.call(request, load.signal);
      }).then(result => {
        // A linked server with an older web app knows only its home page.
        if (result?.error !== "Unsupported request" || !engineModes[mode] || load.signal.aborted) return result;
        return source.call({ op: mode === "show" ? "authorize" : "home" }, load.signal);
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
            entry.canCopy = !!result.canCopy;
            entry.canSave = !!result.canSave;
            if (request.op === "home") entry.version = result.version ?? "";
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
    reconcile, invalidate, switchTo,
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
