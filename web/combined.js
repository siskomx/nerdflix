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

export function groupTitles(entries, section) {
  const groups = new Map();
  for (const { source, data } of entries) {
    const rows = data?.[section];
    if (!Array.isArray(rows)) continue;
    for (const item of rows) {
      if (!item || typeof item.title !== "string") continue;
      const show = item.type === "show";
      if (show ? typeof item.key !== "string" : !Number.isSafeInteger(item.id)) continue;
      const own = JSON.stringify([source.id, item.type, show ? item.key : item.id]);
      const episode = item.type === "episode" && Number.isInteger(item.season) && Number.isInteger(item.episode);
      const reliable = (item.type === "movie" || episode) && Number.isSafeInteger(item.tmdbId) && item.tmdbId > 0;
      const key = reliable ? JSON.stringify([item.type, item.tmdbId, item.season, item.episode]) : own;
      if (!groups.has(key)) groups.set(key, new Map());
      groups.get(key).set(own, { source, item });
    }
  }
  return Array.from(groups.values(), group => [...group.values()]);
}

const headings = { resume: "Continue watching", recent: "Recently added", movies: "Movies", shows: "Shows", saved: "Watchlist", results: "Search results" };

export function combinedView(root, sources, controls) {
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
  const entries = new Map();
  let mode = "home", query = "", timer, disposed = false;
  const tabsByMode = new Map();
  function switchTo(next, term = "") {
    mode = next; query = term; input.value = term;
    clearTimeout(timer);
    refresh();
  }
  for (const [id, title] of [["home","Home"], ["resume","Continue watching"], ["watchlist","Watchlist"]]) {
    const tab = button(title, () => switchTo(id));
    tabsByMode.set(id, tab);
    tabs.append(tab);
  }
  const search = () => {
    const term = input.value.trim();
    switchTo(term ? "search" : "home", term);
  };
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(search, 350); };
  input.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); search(); } };
  top.append(el("h1", "", "All libraries"), input, button("Refresh", () => refresh()));
  root.replaceChildren(top, tabs, controls, status, notice, content);

  function card(variants) {
    const wrap = el("article", "nf-title");
    const open = button("", () => act("open"));
    open.className = "nf-open";
    const picker = el("select");
    const save = button("", () => act("save"));
    let selected;
    async function act(op) {
      const { source, item } = selected;
      const target = item.type === "show" ? { key: item.key } : { id: item.id };
      picker.disabled = open.disabled = save.disabled = true;
      notice.textContent = "";
      try {
        const result = await source.call({ op, ...target, saved: !item.watchlist });
        if (disposed || !wrap.isConnected) return;
        if (result.error) throw Error(result.error);
        if (op === "save") {
          const saved = !item.watchlist;
          for (const rows of Object.values(entries.get(source.id)?.data || {})) {
            if (Array.isArray(rows)) for (const other of rows) {
              if (other.id === item.id) other.watchlist = saved;
            }
          }
          if (mode === "watchlist") {
            const data = entries.get(source.id).data;
            data.saved = data.saved.filter(i => i.id !== item.id);
          }
          render();
          notice.textContent = (saved ? "Added to " : "Removed from ") + source.label + " watchlist.";
        }
      } catch (e) { notice.textContent = source.label + " · " + e.message; }
      finally { picker.disabled = open.disabled = save.disabled = false; }
    }
    function choose(index) {
      selected = variants[index];
      const { source, item } = selected;
      const poster = el("div", "nf-poster", item.title);
      if (typeof item.poster === "string" && /^\/?[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(item.poster)) {
        const img = el("img");
        img.loading = "lazy"; img.referrerPolicy = "no-referrer"; img.alt = "";
        img.onerror = () => img.remove();
        img.src = source.origin + "/api/img/w342/" + item.poster.replace(/^\//,"");
        poster.append(img);
      }
      const facts = [item.year, item.type === "episode" && `S${item.season} E${item.episode}`,
        item.artist, item.resolution, item.progress?.resumable && Math.floor(item.progress.pos / 60) + " min in"];
      open.replaceChildren(poster, el("strong", "", item.title), el("small", "", facts.filter(Boolean).join(" · ")));
      open.setAttribute("aria-label", "Open " + item.title + " on " + source.label);
      save.hidden = item.type === "show";
      save.textContent = item.watchlist ? "− Watchlist" : "+ Watchlist";
      save.setAttribute("aria-pressed", String(!!item.watchlist));
    }
    wrap.append(open);
    if (variants.length > 1) {
      picker.setAttribute("aria-label", "Choose source for " + variants[0].item.title);
      variants.forEach(({ source, item }, i) => picker.add(new Option(source.label + (item.resolution ? " · " + item.resolution : ""), i)));
      picker.onchange = () => choose(picker.selectedIndex);
      wrap.append(picker);
    } else wrap.append(el("span", "nf-origin", variants[0].source.label));
    wrap.append(save);
    choose(0);
    return wrap;
  }

  function render() {
    if (disposed) return;
    tabsByMode.forEach((b, id) => b.setAttribute("aria-pressed", String(mode === id)));
    status.replaceChildren();
    const ready = [];
    for (const source of sources) {
      const entry = entries.get(source.id);
      if (entry?.data) ready.push(entry);
      const chip = el("div", "nf-source");
      const label = el("span", "", source.label + " · " + (entry?.error || entry?.profile || (entry?.data ? "Online" : "Loading…")));
      label.title = source.origin;
      chip.append(label);
      if (entry?.error) chip.append(button("Retry", () => refresh(source)));
      if (source.remove) chip.append(button("Disconnect", () => {
        source.remove(); entries.delete(source.id); render();
      }));
      status.append(chip);
    }
    content.replaceChildren();
    const sections = mode === "home" ? ["resume","recent","movies","shows"] :
      [mode === "search" ? "results" : mode === "watchlist" ? "saved" : "resume"];
    for (const section of sections) {
      const groups = groupTitles(ready, section);
      if (!groups.length) continue;
      const grid = el("div", "nf-grid");
      if (mode === "home") grid.classList.add("nf-rail");
      grid.append(...groups.map(card));
      content.append(el("h2", "", headings[section]), grid);
    }
    if (!content.childElementCount) {
      const waiting = sources.some(s => !entries.get(s.id)?.done);
      content.append(el("p", "", waiting ? "Loading libraries…" : ready.length ? "No titles here yet." :
        sources.length ? "No libraries available. Check the sources above." : "Choose a library to begin."));
    }
  }
  function refresh(only) {
    if (disposed) return;
    notice.textContent = "";
    const request = { op: mode === "resume" ? "home" : mode, query };
    for (const source of only ? [only] : sources) {
      const entry = { source };
      entries.set(source.id, entry);
      Promise.resolve().then(() => source.call(request)).then(result => {
        if (result?.data) { entry.data = result.data; entry.profile = result.profile; }
        else entry.error = result?.error || "Unavailable";
      }).catch(() => { entry.error = "Offline"; }).finally(() => {
        entry.done = true;
        if (entries.get(source.id) === entry) render();
      });
    }
    render();
  }
  refresh();
  return { refresh, dispose() { disposed = true; clearTimeout(timer); entries.clear(); } };
}
