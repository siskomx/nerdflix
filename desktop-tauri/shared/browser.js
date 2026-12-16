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
    if (current !== latestAddress && snapshot) {
      const saved = snapshot.marks.some(mark => mark.u === current);
      bookmarks.options[1] = new Option(saved ? "Remove current bookmark" : "Save current page", saved ? "remove" : "save");
    }
    latestAddress = current;
    back.disabled = !state.back;
    forward.disabled = !state.forward;
    shield.setAttribute("aria-pressed", String(state.shield));
    const label = state.shield ? "Shield on" : "Shield off";
    if (shield.textContent !== label) shield.textContent = label;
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

const bookmarks = document.querySelector("#bookmarks");
let snapshot;
let loadingMarks = false;
function noticeText(text) {
  document.querySelector("#message").textContent = text;
  if (!notice.open) notice.showModal();
}
async function bookmarkAction(op = "list", index, silent = false) {
  if (loadingMarks) return;
  loadingMarks = true;
  const page = latestAddress;
  const url = op === "open" ? snapshot?.marks[index]?.u : op === "list" ? undefined : page;
  try {
    // The native player handles authentication and checks the active profile.
    const reply = await control("bookmarks", JSON.stringify({ op, index, url, target: op === "send" ? snapshot?.devices?.[index]?.id : undefined, scope: snapshot?.scope }));
    if (reply.error) throw Error(reply.error);
    if (op === "open") {
      if (reply.navigate !== url) throw Error("Refresh bookmarks first.");
      return await update("navigate", url);
    }
    if (op === "send") return noticeText(reply.message);
    snapshot = reply;
    const saved = snapshot.marks.some(mark => mark.u === latestAddress);
    bookmarks.replaceChildren(new Option("★ Bookmarks", ""),
      new Option(saved ? "Remove current bookmark" : "Save current page", saved ? "remove" : "save"),
      ...(snapshot.devices?.length ? snapshot.devices.map((d, i) => new Option("Send to " + d.name, "send-" + i))
        : [new Option("Queue for TV browser (any TV)", "send")]), new Option("Refresh bookmarks", "list"));
    const group = document.createElement("optgroup");
    group.label = snapshot.profile;
    snapshot.marks.forEach(({ t, u }, i) => {
      const option = new Option(t, "open-" + i);
      option.title = u;
      group.append(option);
    });
    bookmarks.append(group);
    if (!snapshot.marks.length) bookmarks.append(Object.assign(new Option("No bookmarks yet", ""), { disabled: true }));
  } catch (error) {
    snapshot = null;
    bookmarks.replaceChildren(new Option("★ Bookmarks", ""), new Option("Load bookmarks", "list"));
    if (!silent) noticeText(String(error.message || error));
  } finally { loadingMarks = false; }
}
bookmarks.addEventListener("change", () => {
  const [op, index] = bookmarks.value.split("-");
  bookmarks.selectedIndex = 0;
  if (op) void bookmarkAction(op, index === undefined ? undefined : Number(index));
});
window.addEventListener("focus", () => void bookmarkAction("list", undefined, true));
void bookmarkAction("list", undefined, true);
