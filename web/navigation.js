import { h, icon, toast } from "./ui.js";

const endpoint = "/api/profile/navigation";
const icons = { movies: "play", shows: "tv", tv: "tv", libraries: "library", browser: "globe",
  music: "music", web: "globe", youtube: "play", radio: "music", podcasts: "music", playlists: "list" };
let original, state, adult = false;
export const canBrowse = () => adult;
export const menuLayout = () => state?.layout;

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
  bar.classList.toggle("personal", !!layout);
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
  state = { session, key, labels, shared: data.layout, device: valid(local), layout: valid(local) ? local : data.layout };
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
