const toolbar = document.querySelector("#toolbar");
const address = document.querySelector("#address");
const back = document.querySelector("#back");
const forward = document.querySelector("#forward");
const shield = document.querySelector("#shield");
const notice = document.querySelector("#notice");
const control = window.nerdflixBrowserChrome?.control
  ?? ((command, value) => window.__TAURI__.core.invoke("browser_control", { command, value }));

let latestAddress = "";
let pending;

function addressOrSearch(raw) {
  const input = raw.trim();
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(input)) return input;
  if (/^(?:[^\s/:]+\.[^\s/:]+|localhost|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#]\S*)?$/i.test(input)) {
    return `https://${input}`;
  }
  const search = new URL("https://duckduckgo.com/");
  search.searchParams.set("q", input);
  return search.href;
}

async function refresh(command, value) {
  try {
    const state = await control(command, value);
    const current = state.address === "about:blank" ? "" : state.address;
    if (document.activeElement !== address || address.value === latestAddress) address.value = current;
    latestAddress = current;
    back.disabled = !state.back;
    forward.disabled = !state.forward;
    shield.setAttribute("aria-pressed", String(state.shield));
    shield.textContent = state.shield ? "Shield on" : "Shield off";
    shield.title = state.shield ? "Tracking protection on" : "Tracking protection off";
  } catch (error) {
    if (command === "status") return;
    document.querySelector("#message").textContent = String(error.message || error);
    if (!notice.open) notice.showModal();
  }
}

function update(command, value) {
  if (command === "status" && pending) return pending;
  const next = Promise.resolve(pending).then(() => refresh(command, value));
  pending = next;
  void next.finally(() => { if (pending === next) pending = null; });
  return next;
}

toolbar.addEventListener("submit", event => {
  event.preventDefault();
  if (address.value.trim()) void update("navigate", addressOrSearch(address.value)).then(() => { if (!notice.open) address.blur(); });
});
for (const command of ["back", "forward", "reload", "shield"]) {
  document.getElementById(command).addEventListener("click", () => void update(command));
}
setInterval(() => { if (!document.hidden) void update("status"); }, 500);
void update("status");
