import { combinedView } from "./combined.js";

const invoke = window.__TAURI__.core.invoke;
const navigation = document.querySelector("#library-navigation");
const servers = document.querySelector("#servers-tab");
const browse = document.querySelector("#all-libraries");
const myServer = document.querySelector("#my-server");
const toolbar = document.querySelector(".hybrid-toolbar");
const categories = [...document.querySelectorAll("[data-library-view]")];
const notice = document.querySelector("#hybrid-notice");
const root = document.querySelector("#combined");
const settings = document.querySelector("#connection-settings");
const getChoices = (requested = []) => invoke("combined_sources", { requested });
const localOrigin = choices => choices.find(library => library.id === "local")?.origin ?? null;
let active;
let opening = false;
let opened = false;
let route = "settings";
let browseTab = browse;

function show(page, button) {
  route = page;
  notice.textContent = "";
  document.body.dataset.hybridPage = page;
  settings.hidden = page === "browse";
  toolbar.hidden = !document.body.dataset.mode;
  for (const tab of navigation.querySelectorAll("button")) {
    tab.setAttribute("aria-pressed", String(tab === button));
  }
  document.querySelector("#settings-title").textContent = page === "server" ? "My server" :
    document.body.dataset.mode ? "Settings" : "Connect to a server";
}

function close() {
  active?.view.dispose();
  active = null;
  root.replaceChildren();
  root.hidden = true;
}

async function update() {
  const selection = active;
  const sources = selection?.sources.slice() ?? [];
  const requested = selection?.mode === "mesh" ? sources.map(({ id, session }) => ({ id, session })) : [];
  const { mode, choices, selected } = await getChoices(requested);
  if (active !== selection) return;
  if (selection && (selection.sources.length !== sources.length ||
      sources.some((source, index) => selection.sources[index] !== source))) return;
  if (selection && (mode !== selection.mode || localOrigin(choices) !== selection.origin ||
      sources.some(source => !choices.some(library => library.id === source.id)) ||
      (mode === "mesh" && (sources.length !== selected.length ||
        sources.some((source, index) => source.id !== selected[index]))))) {
    close();
    if (route === "browse") void openBrowse(browseTab);
  }
  navigation.hidden = false;
  const hybrid = !!document.body.dataset.mode;
  myServer.hidden = !hybrid;
  toolbar.hidden = !hybrid;
  if (!opened && hybrid && choices.length && route === "settings") void openBrowse(browse);
}
update().catch(() => {});
window.addEventListener("nerdflix-libraries-changed", () => { void update().catch(() => {}); });
window.addEventListener("focus", () => {
  void update().then(() => active?.view.refreshReturned()).catch(() => {});
});

servers.onclick = () => {
  show("settings", servers);
};
const browser = document.querySelector("#open-browser");
browser.onclick = async () => {
  notice.textContent = "";
  try {
    await invoke("local_library", { action: "browser" });
  } catch (error) { notice.textContent = String(error); }
};
myServer.onclick = () => show("server", myServer);
document.querySelector("#connect-library").onclick = () => {
  show("settings", servers);
  const address = document.querySelector("#address");
  if (address.closest("[hidden]")) document.querySelector('[data-mode="mesh"]').focus();
  else address.focus();
};
document.querySelector("#library-back").onclick = () => void openBrowse(browse);
browse.onclick = () => void openBrowse(browse);
for (const tab of categories) tab.onclick = () => void openBrowse(tab);
for (const tab of navigation.querySelectorAll("[data-local-section]")) {
  tab.onclick = async () => {
    notice.textContent = "";
    try {
      await invoke("local_library", { action: tab.dataset.localSection });
    } catch (error) {
      notice.textContent = String(error);
    }
  };
}

async function openBrowse(tab) {
  opened = true;
  browseTab = tab;
  show("browse", tab);
  if (active) {
    active.view.switchTo?.(tab.dataset.libraryView || "home");
    return;
  }
  if (opening) return;
  opening = true;
  let options;
  try {
    options = await getChoices();
  } catch {
    if (route === "browse") show("settings", servers);
    return;
  } finally {
    opening = false;
  }
  const { mode, choices, selected } = options;
  const origin = localOrigin(choices);
  function sourceFor(library) {
    const session = crypto.randomUUID();
    const source = { ...library, label: library.id === "local" ? "This PC" : library.label, session, call(request) {
      return invoke("combined_library", { id: library.id, session, request, mode, localOrigin: origin })
        .then(result => {
          if (result?.origin) source.origin = result.origin; // it may have moved to its other address
          return result;
        })
        .catch(error => ({ error: String(error) }));
    } };
    return source;
  }
  const sources = selected.map(id => sourceFor(choices.find(library => library.id === id)));
  const controls = document.createElement("div");
  controls.className = "nf-controls";
  const tip = document.createElement("p");
  tip.className = "nf-tip";
  tip.setAttribute("role", "status");
  if (!choices.length || mode !== "server") {
    tip.textContent = !choices.length
      ? (mode === "client" ? "Connect to a server and sign in from Servers to add a library."
        : "Start the server on this PC or connect a paired server in Settings.")
      : "";
  }
  controls.append(tip);
  const buttons = new Map();
  let changing = false;
  for (const library of choices) {
    const button = document.createElement("button");
    button.textContent = library.id === "local" ? "This PC" : library.label;
    button.title = library.origin;
    button.setAttribute("aria-pressed", String(selected.includes(library.id)));
    button.disabled = library.id === "local";
    buttons.set(library.id, button);
    button.onclick = async () => {
      if (changing) return;
      changing = true;
      button.disabled = true;
      tip.textContent = "";
      const selection = active;
      const existing = sources.some(source => source.id === library.id);
      const next = sources.filter(source => source.id !== library.id);
      const added = existing ? null : sourceFor(library);
      try {
        if (added && mode === "mesh") {
          const result = await added.call({ op: "authorize" });
          if (result.error || !result.data) throw Error(result.error || "Sign in again");
        }
        if (active !== selection) return;
        if (added) next.push(added);
        const requested = next.map(({ id, session }) => ({ id, session }));
        const result = await getChoices(requested);
        if (active !== selection) return;
        if (result.mode !== mode || localOrigin(result.choices) !== origin) {
          close();
          if (route === "browse") void openBrowse(browseTab);
          return;
        }
        sources.splice(0, sources.length, ...result.selected.map(id => next.find(source => source.id === id)));
        for (const [id, control] of buttons) {
          control.setAttribute("aria-pressed", String(result.selected.includes(id)));
        }
        selection.view.reconcile();
        if (added && sources.includes(added)) selection.view.refresh(added);
      } catch (error) {
        tip.textContent = error.message || String(error);
      } finally {
        changing = false;
        button.disabled = false;
      }
    };
    controls.append(button);
  }
  root.hidden = false;
  const view = combinedView(root, sources, controls, {
    engine: "native-rust",
    browse: document.body.dataset.mode ? { deviceAction: origin ? undefined : () => myServer.click() } : undefined,
    batch: request => invoke("combined_batch", { input: JSON.stringify(request) }).then(JSON.parse),
  });
  active = { view, mode, origin, sources };
  if (browseTab.dataset.libraryView && browseTab.dataset.libraryView !== "home") {
    view.switchTo?.(browseTab.dataset.libraryView);
  }
}
