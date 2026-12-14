import { h, btn, toast } from "./ui.js";

const url = id => "/api/web/" + encodeURIComponent(id);
const playableId = id => /^w[1-9]\d*$/.test(id || "");

function card(item) {
  if (!playableId(item.id)) return null;
  const poster = /^\/api\/webart\/w\d+\.img$/.test(item.poster || "") ? item.poster : null;
  return h("a", { class: "card", href: "#/web/" + item.id },
    h("div", { class: "poster" }, poster && h("img", { src: poster, alt: "", loading: "lazy", onerror: e => e.target.remove() })),
    h("div", { class: "ct" }, item.title),
    item.year && h("div", { class: "cs" }, item.year));
}

export async function webVideo(id, session, play, tabs, current) {
  const root = h("div", null, h("h1", null, "Video"), tabs);
  if (id) {
    if (!playableId(id)) return root;
    const item = await session.api(url(id));
    if (!current()) return root;
    const servers = h("select", { "aria-label": "Playback server" }, (item.servers || []).map((mirror, index) =>
      h("option", { value: index }, [mirror.name, mirror.lang, mirror.quality].filter(Boolean).join(" · "))));
    root.append(h("section", { class: "panel" }, h("h2", null, item.title), item.overview && h("p", null, item.overview),
      item.canPlay === false ? h("p", { class: "note" }, "This host cannot play web video.") :
        item.servers?.length ? h("div", { class: "actions" }, servers, btn("Play", "primary", () => {
          if (current()) play({ ...item, type: "web", mirror: Number(servers.value) }, { session });
        })) : h("p", { class: "note" }, "No playable mirror is available.")),
    ...(item.seasons || []).map(season => h("section", { class: "panel" }, h("h2", null, "Season " + season.season),
      h("div", { class: "grid" }, season.episodes.map(card)))));
    return root;
  }

  const sources = await session.api("/api/web/sources").catch(() => null);
  if (!current()) return root;
  if (!sources?.length) {
    root.append(h("p", { class: "note" }, sources ? "No web sources are configured." : "Web video is unavailable on this server."));
    return root;
  }
  const source = h("select", { "aria-label": "Web source" }, sources.map(s => h("option", { value: s.id }, s.name)));
  const category = h("select", { "aria-label": "Category" });
  const query = h("input", { type: "search", maxLength: 120, "aria-label": "Search web video" });
  const note = h("p", { role: "status", class: "note" });
  const grid = h("div", { class: "grid" });
  let generation = 0, page = 0, controller;
  const more = btn("More", "", () => load(false));
  async function load(reset, newSource = false) {
    const mark = ++generation;
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const base = "/api/web/sources/" + Number(source.value);
    const term = query.value.trim(), search = !!term;
    if (reset) {
      page = 0;
      grid.replaceChildren();
    }
    more.hidden = true;
    try {
      if (newSource) {
        const kinds = await session.api(base + "/kinds", { signal });
        if (!current() || generation !== mark) return;
        category.replaceChildren(h("option", { value: "" }, "All categories"),
          ...kinds.map(kind => h("option", { value: kind }, kind)));
      }
      const path = search ? "/api/web/search?" + new URLSearchParams({ q: term }) :
        base + "/items?" + new URLSearchParams({ cat: category.value, page });
      const items = await session.api(path, { signal });
      if (!current() || generation !== mark) return;
      grid.append(...items.map(card).filter(Boolean));
      note.textContent = !grid.childElementCount ? "No titles found." : "";
      page++;
      more.hidden = search || items.length < 200;
    } catch (error) {
      if (!signal.aborted && current() && generation === mark) note.textContent = error.message;
    }
  }
  source.onchange = () => { query.value = ""; load(true, true); };
  category.onchange = () => load(true);
  const form = h("form", { class: "actions", onsubmit: e => { e.preventDefault(); load(true); } },
    source, category, query, h("button", { class: "btn", type: "submit" }, "Search"));
  root.append(form, note, grid, more);
  load(true, true);
  return root;
}

export async function webSourcesPanel(session) {
  let sources = await session.api("/api/web/sources").catch(() => null);
  if (!sources) return null;
  const list = h("div");
  const name = h("input", { placeholder: "Source name", maxLength: 40, "aria-label": "Source name" });
  const sites = h("textarea", { placeholder: "Site URLs", rows: 2, "aria-label": "Site URLs" });
  const adapter = h("input", { type: "file", accept: ".py", "aria-label": "Python adapter" });
  const pages = h("input", { type: "number", min: 1, max: 50, value: 5, "aria-label": "Pages per section" });
  const manage = async (button, operation) => {
    if (button.disabled || !session.isCurrent()) return;
    button.disabled = true;
    try {
      await operation();
      sources = await session.api("/api/web/sources");
      if (session.isCurrent()) draw();
    } catch (error) { toast(error.message); }
    finally { button.disabled = false; }
  };
  function draw() {
    list.replaceChildren(...sources.map(source => {
      const label = h("input", { value: source.name, maxLength: 40, "aria-label": "Rename " + source.name });
      const path = "/api/web/sources/" + source.id;
      return h("div", { class: "setrow wrap" }, label,
        btn("Rename", "", e => manage(e.currentTarget, () => session.action(path, { method: "PUT", body: { name: label.value } }))),
        btn("Refresh", "", e => manage(e.currentTarget, async () => {
          const run = await session.action(path + "/refresh?" + new URLSearchParams({ pages: pages.value }), { method: "POST" });
          toast(run.added + " titles refreshed");
        })),
        btn("Remove", "", e => {
          if (confirm("Remove " + source.name + " and its cached catalog?")) manage(e.currentTarget, () => session.action(path, { method: "DELETE" }));
        }));
    }));
  }
  draw();
  return h("section", { class: "panel" }, h("h2", null, "Web sources"), list, pages,
    h("p", { class: "note" }, "Upload only a Python adapter you trust to run with the server user's permissions. The server must allow trusted adapters."),
    h("div", { class: "actions" }, name, sites, adapter, btn("Add source", "primary", e => manage(e.currentTarget, async () => {
      const file = adapter.files[0];
      if (!file || file.size > 200_000) throw Error("Choose a Python adapter file up to 200 KB.");
      const script = await file.text();
      await session.action("/api/web/sources", { method: "POST", body: { name: name.value, api: sites.value, script } });
      adapter.value = name.value = sites.value = "";
    }))));
}
