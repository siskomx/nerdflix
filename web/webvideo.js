import { h, btn, toast } from "./ui.js";
import { fmtBytes } from "./api.js";

const url = id => "/api/web/" + encodeURIComponent(id);
const playableId = id => /^w[1-9]\d*$/.test(id || "");

function card(item, wide) {
  if (!playableId(item.id)) return null;
  const poster = /^\/api\/webart\/w\d+\.img$/.test(item.poster || "") ? item.poster : null;
  return h("a", { class: "card", href: "#/web/" + item.id },
    h("div", { class: "poster", style: wide ? { aspectRatio: "4 / 3" } : null }, poster && h("img", { class: "art", src: poster, alt: "", loading: "lazy", onerror: e => e.target.remove(),
      // archive.org's own pictures are stills. Show them whole between the posters.
      onload: e => { if (!wide && e.target.naturalWidth > e.target.naturalHeight) e.target.style.objectFit = "contain"; } })),
    h("div", { class: "ct" }, item.title),
    item.year && h("div", { class: "cs" }, item.year));
}

const running = save => save.state === "queued" || save.state === "saving";

/** Downloads to the library, updated while any of them runs. Only shown to people who can save. */
export function savesPanel(session, current) {
  const list = h("div");
  const panel = h("section", { class: "panel", hidden: true, "aria-label": "Saving to your library" }, h("h2", null, "Saving to your library"), list);
  let timer;
  const refresh = async () => {
    clearTimeout(timer);
    if (!current()) return;
    const saves = await session.api("/api/web/saves").catch(() => null);
    if (!current() || !saves) return;
    panel.hidden = !saves.length;
    list.replaceChildren(...saves.map(save => {
      const share = save.total ? Math.floor(save.done / save.total * 100) : 0;
      return h("div", { class: "setrow wrap" }, h("span", null, save.title),
        h("span", { class: "note" }, save.state === "queued" ? "Waiting" : save.state === "saved" ? "Saved" :
          save.state === "failed" ? save.error : save.total ? `${share}% of ${fmtBytes(save.total)}` : fmtBytes(save.done)),
        save.canRetry && btn("Retry", "pill", async () => {
          try { await session.action("/api/web/saves/" + save.id + "/retry", { method: "POST" }); }
          catch (error) { toast(error.message); }
          refresh();
        }),
        btn(running(save) ? "Cancel" : "Clear", "pill", async () => {
          try { await session.action("/api/web/saves/" + save.id, { method: "DELETE" }); }
          catch (error) { toast(error.message); }
          refresh();
        }));
    }));
    if (saves.some(running)) timer = setTimeout(refresh, 2000);
  };
  refresh();
  return { panel, refresh };
}

const LIBRARY = "hmp_save_library";
async function saveControls(session, item, servers, refresh) {
  if (!item.servers?.some(server => server.canSave)) return null;
  const libraries = await session.api("/api/libraries").catch(() => []);
  if (!libraries.length) return h("p", { class: "note" }, "Add a library folder in Settings to save this video.");
  let last;
  try { last = localStorage.getItem(LIBRARY); } catch { /* ignore */ }
  const library = h("select", { "aria-label": "Save to library" },
    libraries.map(l => h("option", { value: l.id, selected: String(l.id) === last }, l.name)));
  const save = btn("Save to library", "", async () => {
    save.disabled = true;
    try {
      await session.action(url(item.id) + "/save", { method: "POST", body: { server: Number(servers.value), library: Number(library.value) } });
      try { localStorage.setItem(LIBRARY, library.value); } catch { /* ignore */ }
      refresh();
    } catch (error) { toast(error.message); }
    update();
  });
  const update = () => { save.disabled = !item.servers[servers.value]?.canSave; };
  servers.addEventListener("change", update);
  update();
  return h("div", { class: "actions" }, library, save);
}

export async function webVideo(id, session, play, tabs, current) {
  const root = h("div", null, h("h1", null, "Video"), tabs);
  const saves = savesPanel(session, current);
  if (id) {
    if (!playableId(id)) return root;
    const item = await session.api(url(id));
    if (!current()) return root;
    const servers = h("select", { "aria-label": "Playback server" }, (item.servers || []).map((mirror, index) =>
      h("option", { value: index }, [mirror.name, mirror.lang, mirror.quality].filter(Boolean).join(" · "))));
    const canSave = await saveControls(session, item, servers, saves.refresh);
    if (!current()) return root;
    const link = /^https:\/\/archive\.org\/details\//.test(item.link || "") ? item.link : null;
    const poster = item.genres && /^\/api\/webart\/w\d+\.img$/.test(item.poster || "") ? item.poster : null;
    const facts = [item.rating && "★ " + item.rating, item.runtimeMin && item.runtimeMin + " min", item.genres?.join(", ")].filter(Boolean).join(" · ");
    root.append(h("section", { class: "panel" }, h("h2", null, [item.title, item.year && `(${item.year})`].filter(Boolean).join(" ")),
      poster && h("img", { src: poster, alt: "", style: { width: "150px", borderRadius: "8px" } }),
      facts && h("p", null, facts),
      item.cast?.length > 0 && h("p", { class: "note" }, "With " + item.cast.join(", ")),
      item.unlabelled && h("p", { class: "note" }, "This upload has no license label, so its rights are unclear. Check the item page before you watch or save it."),
      item.license && h("p", { class: "note" }, "License: " + item.license + ". The uploader sets this label, so check the item page if it matters."),
      link && h("p", null, h("a", { href: link, target: "_blank", rel: "noopener noreferrer" }, "Open on archive.org")),
      item.overview && h("p", null, item.overview),
      item.notes && h("details", null, h("summary", null, "Uploader's notes"), h("p", { class: "note" }, item.notes)),
      item.canPlay === false ? h("p", { class: "note" }, "This host cannot play web video.") :
        item.servers?.length ? h("div", { class: "actions" }, servers, btn("Play", "primary", () => {
          if (current()) play({ ...item, type: "web", mirror: Number(servers.value) }, { session });
        })) : h("p", { class: "note" }, item.seasons?.length ? "Choose an episode below." : "No playable video is available."),
      canSave,
      item.skipped > 0 && h("p", { class: "note" }, `${item.skipped} ${item.skipped === 1 ? "link was" : "links were"} skipped: torrents and other sites' players are not supported.`)),
    saves.panel,
    ...(item.seasons || []).map(season => h("section", { class: "panel" }, h("h2", null, "Season " + season.season),
      h("div", { class: "grid" }, season.episodes.map(e => card(e, true))))));
    return root;
  }

  const sources = await session.api("/api/web/sources").catch(() => null);
  if (!current()) return root;
  if (!sources?.length) {
    const me = sources && await session.api("/api/me").catch(() => null);
    if (!current()) return root;
    root.append(!sources ? h("p", { class: "note" }, "Add-ons are unavailable on this server.") :
      me?.kind !== "admin" ? h("p", { class: "note" }, "No add-ons yet. The server's admin can add them.") :
        h("section", { class: "panel" }, h("h2", null, "Internet Archive"),
          h("p", null, "Thousands of free classic films, cartoons and TV shows from archive.org. Play them here, or save them to your library."),
          h("div", { class: "actions" }, btn("Turn on Internet Archive", "primary", async e => {
            e.currentTarget.disabled = true;
            try { await session.action("/api/web/sources", { method: "POST", body: { addon: "archive" } }); }
            catch (error) { toast(error.message); }
            if (current()) dispatchEvent(new Event("hashchange"));
          }), h("a", { class: "btn", href: "#/settings/my-libraries" }, "Other add-ons"))));
    return root;
  }
  const source = h("select", { "aria-label": "Add-on" }, sources.map(s => h("option", { value: s.id }, s.name)));
  const category = h("select", { "aria-label": "Category" });
  const query = h("input", { type: "search", maxLength: 120, "aria-label": "Search this add-on", placeholder: "Search" });
  const ALL = "hmp_archive_all";
  const everything = h("input", { type: "checkbox" });
  try { everything.checked = localStorage.getItem(ALL) === "1"; } catch { /* ignore */ }
  const wider = h("p", { class: "note" }, h("label", null, everything, " Show everything. "),
    "Adds uploads without a public domain or Creative Commons label. Their rights are unclear, and some may be copyrighted.");
  everything.onchange = () => { try { localStorage.setItem(ALL, everything.checked ? "1" : "0"); } catch { /* ignore */ } load(true); };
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
    const archive = sources.find(s => String(s.id) === source.value)?.kind === "archive";
    wider.hidden = !archive;
    const all = archive && everything.checked ? { all: 1 } : {};
    if (reset) {
      page = 0;
      grid.replaceChildren();
    }
    more.hidden = true;
    note.textContent = "Loading…";
    try {
      if (newSource) {
        const kinds = await session.api(base + "/kinds", { signal });
        if (!current() || generation !== mark) return;
        category.replaceChildren(h("option", { value: "" }, "All categories"),
          ...kinds.map(kind => h("option", { value: kind }, kind)));
      }
      const path = search ? "/api/web/search?" + new URLSearchParams({ q: term, source: source.value, ...all }) :
        base + "/items?" + new URLSearchParams({ cat: category.value, page, ...all });
      const items = await session.api(path, { signal });
      if (!current() || generation !== mark) return;
      grid.append(...items.map(item => card(item)).filter(Boolean));
      note.textContent = !grid.childElementCount ? "No titles found." : "";
      page++;
      more.hidden = search || items.length < 200;
    } catch (error) {
      if (!signal.aborted && current() && generation === mark) note.textContent = error.message;
    }
  }
  try { source.value = sources.find(s => String(s.id) === sessionStorage.getItem("hmp_addon"))?.id ?? sources[0].id; } catch { /* ignore */ }
  source.onchange = () => { try { sessionStorage.setItem("hmp_addon", source.value); } catch { /* ignore */ } query.value = ""; load(true, true); };
  category.onchange = () => load(true);
  const form = h("form", { class: "actions", onsubmit: e => { e.preventDefault(); load(true); } },
    source, category, query, h("button", { class: "btn", type: "submit" }, "Search"));
  root.append(saves.panel, form, wider, note, grid, more);
  load(true, true);
  return root;
}

/** Servers that this one may fetch files from. Saving a first copy adds one. */
export async function copyServersPanel(session) {
  const servers = await session.api("/api/copies/servers").catch(() => []);
  if (!servers.length) return null;
  const list = h("div");
  const draw = () => list.replaceChildren(...servers.map(origin => h("div", { class: "setrow wrap" }, h("span", null, origin),
    btn("Remove", "", async () => {
      if (!confirm(`Stop copying from ${origin}? Finished copies stay in your library.`)) return;
      try {
        await session.action("/api/copies/servers", { method: "PUT", body: servers.filter(other => other !== origin) });
        servers.splice(servers.indexOf(origin), 1);
        draw();
      } catch (error) { toast(error.message); }
    }))));
  draw();
  return h("section", { class: "panel" }, h("h2", null, "Servers you copy from"),
    h("p", { class: "note" }, "This server may download files that you choose from these servers."), list);
}

export async function webSourcesPanel(session, scripts) {
  const endpoint = "/api/web/sources?manage=1";
  let sources = await session.api(endpoint).catch(() => null);
  if (!sources) return null;
  const list = h("div");
  const name = h("input", { placeholder: "Source name", maxLength: 40, "aria-label": "Source name" });
  const sites = h("textarea", { placeholder: "Site URLs", rows: 2, "aria-label": "Site URLs" });
  const adapter = h("input", { type: "file", accept: ".py", "aria-label": "Python adapter" });
  const pages = h("input", { type: "number", min: 1, max: 50, value: 5, "aria-label": "Pages per section" });
  const link = h("input", { type: "url", placeholder: "https://…/manifest.json", maxLength: 4000, "aria-label": "Add-on link" });
  const archive = btn("Turn on Internet Archive", "", e => manage(e.currentTarget, () => session.action("/api/web/sources", { method: "POST", body: { addon: "archive" } })));
  const manage = async (button, operation) => {
    if (button.disabled || !session.isCurrent()) return;
    button.disabled = true;
    try {
      await operation();
      sources = await session.api(endpoint);
      if (session.isCurrent()) draw();
    } catch (error) { toast(error.message); }
    finally { button.disabled = false; }
  };
  function draw() {
    archive.hidden = sources.some(source => source.kind === "archive");
    list.replaceChildren(...sources.map(source => {
      const label = h("input", { value: source.name, maxLength: 40, "aria-label": "Rename " + source.name });
      const path = "/api/web/sources/" + source.id;
      return h("div", { class: "setrow wrap" }, label,
        btn("Rename", "", e => manage(e.currentTarget, () => session.action(path, { method: "PUT", body: { name: label.value } }))),
        source.kind !== "archive" && btn("Refresh", "", e => manage(e.currentTarget, async () => {
          const run = await session.action(path + "/refresh?" + new URLSearchParams({ pages: pages.value }), { method: "POST" });
          toast(source.kind === "script" ? run.added + " titles refreshed" : "Add-on refreshed");
        })),
        btn("Remove", "", e => {
          if (confirm("Remove " + source.name + "? Videos that you saved stay in your library.")) manage(e.currentTarget, () => session.action(path, { method: "DELETE" }));
        }));
    }));
  }
  draw();
  return h("section", { class: "panel" }, h("h2", null, "Add-ons"),
    h("p", { class: "note" }, "Add-ons show videos from other places under Video, Add-ons. Nerdflix works with Stremio add-on links that lead straight to a video file. It does not use torrents."),
    list, h("div", { class: "actions" }, archive),
    h("form", { class: "actions", onsubmit: e => {
      e.preventDefault();
      manage(e.submitter, async () => {
        const added = await session.action("/api/web/sources", { method: "POST", body: { addon: link.value.trim() } });
        link.value = "";
        toast(added.name + " added");
      });
    } }, link, h("button", { class: "btn primary", type: "submit" }, "Add add-on")),
    h("p", { class: "note" }, "Add only add-ons that you trust. Their makers choose what they list and can see what this server asks for, and you are responsible for having the right to watch it."),
    scripts && h("details", null, h("summary", null, "Python adapters (advanced)"),
      h("p", { class: "note" }, "Upload only a Python adapter you trust to run with the server user's permissions. The server must allow trusted adapters."),
      h("div", { class: "actions" }, name, sites, adapter, pages, btn("Add source", "primary", e => manage(e.currentTarget, async () => {
        const file = adapter.files[0];
        if (!file || file.size > 200_000) throw Error("Choose a Python adapter file up to 200 KB.");
        const script = await file.text();
        await session.action("/api/web/sources", { method: "POST", body: { name: name.value, api: sites.value, script } });
        adapter.value = name.value = sites.value = "";
      })))));
}
