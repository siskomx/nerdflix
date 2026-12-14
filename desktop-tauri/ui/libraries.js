import { combinedView } from "./combined.js";

const invoke = window.__TAURI__.core.invoke;
const toggle = document.querySelector("#all-libraries");
const root = document.querySelector("#combined");
const settings = document.querySelector("#connection-settings");
let view;
let opening = false;
async function available() {
  const libs = await invoke("remembered_servers");
  if (await invoke("local_library", { action: "status" })) {
    libs.unshift({ id: "local", label: "This device", origin: "" });
  }
  return libs;
}
async function update() {
  if (root.hidden) toggle.hidden = !(await available()).length;
}
update().catch(() => {});
window.addEventListener("nerdflix-libraries-changed", () => { void update().catch(() => {}); });
window.addEventListener("focus", () => {
  if (root.hidden) update().catch(() => {});
  else view?.refreshReturned();
});
toggle.onclick = async () => {
  if (!root.hidden) {
    view.dispose();
    root.replaceChildren();
    root.hidden = true;
    settings.hidden = false;
    toggle.textContent = "All libraries";
    void update().catch(() => {});
    return;
  }
  if (opening) return;
  opening = true;
  let libraries;
  try {
    libraries = await available();
  } finally {
    opening = false;
  }
  if (!libraries.length) return;
  const sources = [];
  const controls = document.createElement("div");
  controls.className = "nf-controls";
  for (const library of libraries) {
    const b = document.createElement("button");
    b.textContent = library.label;
    b.title = library.origin;
    b.setAttribute("aria-pressed", "false");
    b.onclick = () => {
      const existing = sources.findIndex(s => s.id === library.id);
      if (existing >= 0) {
        sources.splice(existing, 1);
        view.reconcile();
      } else {
        const session = crypto.randomUUID();
        const source = { ...library, session, async call(request) {
          const result = await invoke("combined_library", { id: library.id, session, request })
            .catch(error => ({ error: String(error) }));
          if (library.id === "local" && result.localOrigin) source.origin = result.localOrigin;
          return result;
        } };
        sources.push(source);
        view.refresh(source);
      }
      b.setAttribute("aria-pressed", String(existing < 0));
    };
    controls.append(b);
  }
  const tip = document.createElement("p");
  tip.className = "nf-tip";
  tip.textContent = "Select the signed-in libraries you want to browse together.";
  controls.prepend(tip);
  root.hidden = false;
  settings.hidden = true;
  toggle.textContent = "Back to Settings";
  view = combinedView(root, sources, controls, {
    engine: "native-rust",
    batch: request => invoke("combined_batch", { input: JSON.stringify(request) }).then(JSON.parse),
  });
};
