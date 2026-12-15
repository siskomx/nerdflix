import { combinedView } from "./combined.js";

const invoke = window.__TAURI__.core.invoke;
const navigation = document.querySelector("#library-navigation");
const servers = document.querySelector("#servers-tab");
const browse = document.querySelector("#all-libraries");
const root = document.querySelector("#combined");
const settings = document.querySelector("#connection-settings");
const getChoices = (requested = []) => invoke("combined_sources", { requested });
const localOrigin = choices => choices.find(library => library.id === "local")?.origin ?? null;
let active;
let opening = false;

function close() {
  active?.view.dispose();
  active = null;
  root.replaceChildren();
  root.hidden = true;
  settings.hidden = false;
  servers.setAttribute("aria-pressed", "true");
  browse.setAttribute("aria-pressed", "false");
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
  }
  navigation.hidden = false;
}
update().catch(() => {});
window.addEventListener("nerdflix-libraries-changed", () => { void update().catch(() => {}); });
window.addEventListener("focus", () => {
  void update().then(() => active?.view.refreshReturned()).catch(() => {});
});

servers.onclick = () => {
  if (!active) return;
  close();
  void update().catch(() => {});
};
browse.onclick = async () => {
  if (active || opening) return;
  opening = true;
  let options;
  try {
    options = await getChoices();
  } catch {
    return;
  } finally {
    opening = false;
  }
  const { mode, choices, selected } = options;
  const origin = localOrigin(choices);
  function sourceFor(library) {
    const session = crypto.randomUUID();
    return { ...library, session, call(request) {
      return invoke("combined_library", { id: library.id, session, request, mode, localOrigin: origin })
        .catch(error => ({ error: String(error) }));
    } };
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
        : "Start hosting or add a paired server from Servers to browse its library.")
      : "Select the signed-in libraries you want to browse together.";
    controls.append(tip);
  }
  const buttons = new Map();
  let changing = false;
  for (const library of choices) {
    const button = document.createElement("button");
    button.textContent = library.label;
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
          void update().catch(() => {});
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
  settings.hidden = true;
  servers.setAttribute("aria-pressed", "false");
  browse.setAttribute("aria-pressed", "true");
  const view = combinedView(root, sources, controls, {
    engine: "native-rust",
    batch: request => invoke("combined_batch", { input: JSON.stringify(request) }).then(JSON.parse),
  });
  active = { view, mode, origin, sources };
};
