import { h, icon, toast } from "./ui.js";

const endpoint = "/api/profile/navigation";
const icons = { movies: "play", shows: "tv", tv: "tv", libraries: "library", browser: "globe",
  music: "music", web: "globe", youtube: "play", radio: "music", podcasts: "music", playlists: "list" };
let original, state, adult = false;
// The dock is a choice for this device: a row of icons at the bottom instead of the sidebar. Phones keep their own bottom bar.
const wide = matchMedia("(min-width:701px)");
const HOME_SCREEN = "nf.device"; // set once by a device that only runs Nerdflix (nerdflix-os/README.md); the dock is on there from the start
const opened = new URLSearchParams(location.search);
if (opened.has("device")) {
  try { localStorage.setItem(HOME_SCREEN, "1"); } catch {}
  if (opened.get("unreachable")) toast(`Could not open ${opened.get("unreachable").slice(0, 100)}. Check the Wi-Fi and the address.`, 7000);
  history.replaceState(history.state, "", location.pathname + location.hash);
}
const stored = key => { try { return localStorage.getItem(key); } catch { return null; } };
const ownDevice = () => stored(HOME_SCREEN) === "1";
const dockOn = () => (stored("nf.dock") ?? (ownDevice() ? "1" : "0")) === "1";
if (dockOn() && wide.matches) document.body.classList.add("dock"); // before sign-in is checked, so the sidebar never flashes up
const DOCK_DEFAULT = ["movies", "shows", "tv", "libraries", "music", "browser"];
function dockItems() {
  let saved;
  try { saved = JSON.parse(stored("nf.dock." + state?.profile)); } catch {}
  const known = id => id !== "browser" || adult;
  if (!Array.isArray(saved)) return DOCK_DEFAULT.filter(known);
  return saved.filter(item => typeof item === "string" ? Object.hasOwn(icons, item) && known(item) : adult && siteAddress(item?.u));
}
function siteAddress(value) {
  const text = String(value ?? "").trim();
  if (!text || text.length > 2000) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : "https://" + text);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && /\.|^localhost$/.test(url.hostname) ? url.href : null;
  } catch { return null; }
}
const siteName = url => {
  const name = new URL(url).hostname.replace(/^www\./, "").split(".")[0];
  return name[0].toUpperCase() + name.slice(1);
};
// The site's own icon over its first letter, so a site without one still gets a tile.
function siteIcon(item) {
  return h("span", { class: "dock-site", "aria-hidden": "true" }, item.t[0].toUpperCase(),
    h("img", { src: new URL("/favicon.ico", item.u).href, alt: "", referrerPolicy: "no-referrer", onerror: e => e.target.remove() }));
}
// ---- dock motion: only transforms and opacity, so an old laptop's graphics chip can keep up. Off under prefers-reduced-motion. ----
const still = matchMedia("(prefers-reduced-motion: reduce)");
const SPRING = "cubic-bezier(.3,1.5,.5,1)";
/** Runs `change`, then slides every surviving [data-id] element from where it was to where it is now. */
function glide(roots, change) {
  const all = () => roots().flatMap((root, n) => [...root.querySelectorAll("[data-id]")].map(el => [n + el.dataset.id, el]));
  const before = new Map(all().map(([key, el]) => [key, el.getBoundingClientRect()]));
  change();
  if (still.matches) return;
  for (const [key, el] of all()) {
    const from = before.get(key), to = el.getBoundingClientRect();
    if (!from) el.animate([{ opacity: 0, scale: .5 }, { opacity: 1, scale: 1 }], { duration: 320, easing: SPRING });
    else if (from.x !== to.x || from.y !== to.y) el.animate([{ translate: `${from.x - to.x}px ${from.y - to.y}px` }, { translate: "0 0" }], { duration: 320, easing: SPRING });
  }
}
/** Slides the highlight under the current item. Called after every page change. */
export function markDock() {
  const bar = document.querySelector("#browse-shell nav"), on = bar.querySelector(".dock-item.on");
  bar.classList.toggle("marked", !!on);
  if (!on) return;
  bar.style.setProperty("--mark", on.offsetLeft + "px");
  on.scrollIntoView({ block: "nearest", inline: "nearest" });
}
/** The site's icon grows to fill the screen while the site loads behind it. */
function zoomInto(link, item) {
  const go = () => { location.href = item.u; };
  if (still.matches) return go();
  const box = link.querySelector(".dock-site").getBoundingClientRect();
  const cover = h("div", { class: "dock-open", style: { transformOrigin: `${box.x + box.width / 2}px ${box.y + box.height / 2}px` } }, siteIcon(item), h("strong", null, item.t));
  document.body.append(cover);
  cover.animate([{ transform: "scale(.03)", opacity: .4, borderRadius: "40vmin" }, { transform: "scale(1)", opacity: 1, borderRadius: "0" }],
    { duration: 380, easing: "cubic-bezier(.2,.8,.2,1)", fill: "forwards" }).finished.then(go, go);
}
window.addEventListener("pageshow", event => { if (event.persisted) document.querySelector(".dock-open")?.remove(); }); // Back from a site

function siteLink(item) {
  return h("a", { href: item.u, class: "dock-item", dataset: { id: item.u }, title: item.t, rel: "noopener noreferrer", onclick(event) {
    if (ownDevice() && !event.ctrlKey && !event.metaKey) { event.preventDefault(); zoomInto(event.currentTarget, item); }
    else if (window.NerdflixBrowser?.open) { event.preventDefault(); Promise.resolve(window.NerdflixBrowser.open(item.u)).catch(e => toast(e.message)); }
    else if (window.HmpAndroid?.openBrowser) { event.preventDefault(); location.href = "hmp-browser://open?url=" + encodeURIComponent(item.u); }
  }, ...(ownDevice() ? {} : { target: "_blank" }) }, siteIcon(item), h("span", null, item.t));
}
export const canBrowse = () => adult;
export const menuLayout = () => dockOn() && wide.matches
  ? { pinned: dockItems().filter(item => typeof item === "string"), start: state?.layout?.start || "home" } : state?.layout;

function renderMenu() {
  const bar = document.querySelector("#browse-shell nav");
  original ??= [...bar.children];
  const home = original.find(a => a.hash === "#/");
  const phone = document.querySelector(".phone-browser");
  const layout = menuLayout();
  phone.hidden = !adult;
  phone.href = layout ? "#/search" : "#/browser";
  phone.title = layout ? "Search" : "Browser";
  phone.setAttribute("aria-label", phone.title);
  phone.replaceChildren(icon(layout ? "search" : "globe", 22));
  original.find(a => a.hash === "#/browser").hidden = !adult;
  const dock = dockOn() && wide.matches, current = bar.querySelector(".on")?.hash;
  document.body.classList.toggle("dock", dock);
  bar.classList.toggle("personal", !!layout && !dock);
  // Startup code shows or hides this entry, so it has to stay on the page.
  const own = original.find(a => a.id === "native-server");
  own.classList.toggle("dock-item", dock);
  if (dock) {
    const names = { movies: "Movies", shows: "Series", tv: "Live TV", libraries: "My Library", music: "Music", browser: "Browser" };
    const item = (id, title, name) => h("a", { href: "#/" + id, class: "dock-item", dataset: { id: id || "home" }, title }, icon(name, 26), h("span", null, title));
    bar.replaceChildren(item("", "Home", "home"),
      ...dockItems().map(entry => typeof entry === "string" ? item(entry, state?.labels.get(entry) || names[entry] || entry, icons[entry]) : siteLink(entry)),
      item("more", "More", "list"), item("settings", "Settings", "gear"), own);
    [...bar.children].forEach((link, index) => { link.style.setProperty("--i", index); link.classList.toggle("on", link.hash === current && link.origin === location.origin); });
    markDock();
    return;
  }
  if (!layout) {
    bar.replaceChildren(...original);
    return;
  }
  const links = [...layout.pinned, "more"].map((id, index) => {
    const title = id === "more" ? "More" : state.labels.get(id);
    const link = h("a", { href: "#/" + id }, icon(icons[id] || "list"),
      id === "libraries" ? [h("span", { class: "desktop-label" }, title), h("span", { class: "phone-label" }, "Library")] : title);
    if (index < 3 || id === "more") link.dataset.phone = "";
    return link;
  });
  bar.style.setProperty("--slots", Math.min(3, layout.pinned.length) + 2);
  bar.replaceChildren(home, ...links, ...original.filter(a => a.hash.startsWith("#/settings")));
}

wide.addEventListener("change", () => { if (original) { renderMenu(); window.dispatchEvent(new Event("hashchange")); } });

export async function loadNavigation(session, me) {
  if (!session.isCurrent()) return;
  state = null;
  adult = me.profileKids === false && me.locked === false;
  renderMenu();
  if (!adult || !me.profile) return;
  const data = await session.api(endpoint).catch(() => null);
  if (!session.isCurrent() || !Array.isArray(data?.sections)) return;
  const labels = new Map(data.sections.filter(([id]) => Object.hasOwn(icons, id)));
  const key = "nf.navigation." + me.profile;
  let local;
  try { local = JSON.parse(localStorage.getItem(key) ?? "false"); } catch {}
  const valid = value => value === null || (Array.isArray(value?.pinned) &&
    value.pinned.every(id => labels.has(id)) && (value.start === "home" || labels.has(value.start)));
  if (!valid(data.layout)) return;
  state = { session, profile: me.profile, key, labels, shared: data.layout, device: valid(local), layout: valid(local) ? local : data.layout };
  renderMenu();
}

export function navigationPanel(session) {
  if (!state || state.session !== session) return null;
  const model = state;
  const panel = h("section", { class: "panel nav-editor" });
  function draw() {
    const { layout, labels } = model;
    const pins = layout ? [...layout.pinned] : matchMedia("(max-width:700px)").matches
      ? ["tv", "browser", "libraries"] : ["movies", "shows", "tv", "libraries", "music", "browser"];
    const list = h("div");
    function rows(focus) {
      list.replaceChildren(...[...pins, ...[...labels.keys()].filter(id => !pins.includes(id))].map(id => {
        const index = pins.indexOf(id), title = labels.get(id);
        const check = h("input", { type: "checkbox", checked: index >= 0, onchange() {
          if (index < 0) pins.push(id); else pins.splice(index, 1);
          rows(id);
        } });
        const move = delta => h("button", { type: "button", class: "btn", disabled: !pins[index + delta],
          "aria-label": "Move " + title + (delta < 0 ? " earlier" : " later"), onclick() {
            pins.splice(index, 1);
            pins.splice(index + delta, 0, id);
            rows(id);
          } }, delta < 0 ? "↑" : "↓");
        return h("div", { class: "nav-choice", dataset: { id } }, h("label", null, check, " ", title),
          index >= 0 ? [move(-1), move(1)] : null);
      }));
      if (focus) list.querySelector('[data-id="' + focus + '"] input').focus();
    }
    rows();
    const start = h("select", { "aria-label": "Startup screen" }, [["home", "Home"], ...labels].map(([id, name]) =>
      h("option", { value: id }, name)));
    start.value = layout?.start || "home";
    const device = h("input", { type: "checkbox", checked: model.device });
    async function save(value, follow = false) {
      if (!session.isCurrent() || state !== model || panel.inert) return;
      panel.inert = true;
      try {
        const local = !follow && device.checked;
        if (!local && !follow) {
          const result = await session.action(endpoint, { method: "PUT", body: value });
          if (!session.isCurrent() || state !== model) return;
          model.shared = result.layout;
        }
        if (local) localStorage.setItem(model.key, JSON.stringify(value));
        else localStorage.removeItem(model.key);
        model.device = local;
        model.layout = local ? value : model.shared;
        renderMenu();
        draw();
        toast("Navigation saved");
      } catch (e) { toast("Could not save navigation. " + e.message); }
      finally { panel.inert = false; }
    }
    panel.replaceChildren(h("h2", { class: "sec" }, "Customize navigation"),
      h("p", { class: "note" }, "Home stays first. Phones show your first three shortcuts and TVs show four. Find the rest in More."),
      h("label", null, "Startup screen ", start), list,
      h("label", null, device, " This device only"),
      h("div", { class: "actions" },
        h("button", { class: "btn primary", onclick: () => save({ pinned: pins, start: start.value }) }, "Save navigation"),
        h("button", { class: "btn", onclick: () => save(null) }, "Restore defaults"),
        model.device && h("button", { class: "btn", onclick: () => save(null, true) }, "Use profile")));
  }
  draw();
  return panel;
}

export function dockPanel(session) {
  if (!state || state.session !== session) return null;
  const { labels, profile } = state;
  const panel = h("section", { class: "panel nav-editor dock-editor" });
  const id = item => typeof item === "string" ? item : item.u;
  const title = item => typeof item === "string" ? labels.get(item) || item : item.t;
  const current = () => session.isCurrent() && state?.session === session;
  function save(items) {
    if (!current()) return;
    try { localStorage.setItem("nf.dock." + profile, JSON.stringify(items)); }
    catch { toast("This browser could not save the dock."); }
    renderMenu();
  }
  function draw(focus) {
    const items = dockItems(), on = dockOn();
    const change = (next, key) => glide(() => [panel, document.querySelector("#browse-shell nav")], () => { save(next); draw(key); });
    const row = (item, index) => {
      const move = delta => h("button", { type: "button", class: "btn", disabled: !items[index + delta],
        "aria-label": "Move " + title(item) + (delta < 0 ? " earlier" : " later"), onclick() {
          const next = items.toSpliced(index, 1);
          next.splice(index + delta, 0, item);
          change(next, id(item));
        } }, delta < 0 ? "↑" : "↓");
      return h("div", { class: "nav-choice", dataset: { id: id(item) } },
        typeof item === "string" ? icon(icons[item], 24) : siteIcon(item),
        h("span", { class: "dock-name" }, title(item), typeof item === "string" ? null : h("small", null, new URL(item.u).hostname)),
        move(-1), move(1), h("button", { type: "button", class: "btn", "aria-label": "Remove " + title(item) + " from the dock",
          onclick: () => change(items.toSpliced(index, 1)) }, "Remove"));
    };
    const spare = [...labels.keys()].filter(key => !items.includes(key));
    const name = h("input", { "aria-label": "Website name", placeholder: "Name (optional)", maxLength: 40 });
    const address = h("input", { type: "url", inputMode: "url", autocomplete: "off", autocapitalize: "off", "aria-label": "Website address", placeholder: "netflix.com", maxLength: 2000 });
    const add = event => {
      event.preventDefault();
      const u = siteAddress(address.value);
      if (!u) { toast("Enter a website address, such as netflix.com."); address.focus(); return; }
      change([...items.filter(item => item?.u !== u), { t: name.value.trim() || siteName(u), u }], u);
      toast("Added to the dock");
    };
    const toggle = h("input", { type: "checkbox", checked: on, onchange() {
      try { localStorage.setItem("nf.dock", toggle.checked ? "1" : "0"); } catch {}
      renderMenu();
      draw();
    } });
    panel.replaceChildren(h("h2", { class: "sec" }, "Dock"),
      h("p", { class: "note" }, "A row of icons at the bottom instead of the side menu, on this device only. Phones keep their own bottom bar."),
      h("label", null, toggle, " Use the dock"),
      ...(on ? [h("div", null, items.map(row)),
        spare.length ? h("div", { class: "actions" }, spare.map(key => h("button", { type: "button", class: "btn", onclick: () => change([...items, key], key) }, "+ " + labels.get(key)))) : null,
        h("h3", null, "Add a website"),
        h("form", { class: "dock-add", noValidate: true, onsubmit: add }, address, name, h("button", { class: "btn primary" }, "Add to dock")),
        h("div", { class: "actions" }, h("button", { type: "button", class: "btn", onclick() {
          try { localStorage.removeItem("nf.dock." + profile); } catch {}
          renderMenu();
          draw();
        } }, "Restore defaults"))] : []).filter(Boolean));
    if (focus) [...panel.querySelectorAll(".nav-choice")].find(el => el.dataset.id === focus)?.querySelector(".btn:not(:disabled)")?.focus();
  }
  draw();
  return panel;
}
