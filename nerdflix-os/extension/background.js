// Read each time: the browser keeps an old copy of scripts it imports here, also after the owner chose another server.
let NERDFLIX, HOME;
const ready = fetch(chrome.runtime.getURL("address.js")).then(reply => reply.text()).then(text => {
  NERDFLIX = JSON.parse(text.match(/"[^"]+"/)[0]);
  HOME = new URL(NERDFLIX).origin;
});

// ---- device controls: page.js asks, the bridge program answers ----
let bridge, last = 0;
const waiting = new Map();
function connect() {
  if (bridge) return bridge;
  bridge = chrome.runtime.connectNative("org.nerdflix.os");
  bridge.onMessage.addListener(({ id, event, ...answer }) => {
    if (event === "home") return void home();
    waiting.get(id)?.(answer);
    waiting.delete(id);
  });
  bridge.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message || "The device controls stopped.";
    bridge = null;
    for (const reply of waiting.values()) reply({ error });
    waiting.clear();
    setTimeout(connect, 2000); // the home key needs it
  });
  return bridge;
}
connect();
chrome.runtime.onMessage.addListener((ask, sender, reply) => {
  if (ask === "home") return void home(sender.tab.id);
  if (ask.touched) return void chrome.tabs.sendMessage(sender.tab.id, ask, { frameId: 0 }).catch(() => {});
  ready.then(() => request(ask, sender, reply));
  return true;
});
function request(ask, sender, reply) {
  // The page that shows while another computer's Nerdflix does not answer.
  if (ask === "own" && sender.url === WAIT) ask = { do: "server", address: "" };
  else
  // Only Nerdflix itself, in the window's own page. Never a website, never a frame.
  if (sender.id !== chrome.runtime.id || sender.origin !== HOME || sender.frameId !== 0) return reply();
  const id = ++last;
  waiting.set(id, reply);
  try { connect().postMessage({ ...ask, id }); } catch (error) { waiting.delete(id); reply({ error: error.message }); }
}

// ---- the home button: one Nerdflix, without the sign-in windows a website may have left open ----
async function home(tabId) {
  await ready;
  const tabs = await chrome.tabs.query({});
  tabId ??= (await app())?.id ?? tabs[0]?.id;
  for (const tab of tabs) if (tab.id !== tabId) chrome.tabs.remove(tab.id);
  const tab = tabs.find(one => one.id === tabId);
  // Already there: only go to the start page, without loading everything again.
  const there = tab?.url && new URL(tab.url).origin === HOME;
  if (there) chrome.scripting.executeScript({ target: { tabId }, func: () => { document.exitFullscreen?.().catch(() => {}); location.hash = "#/"; } });
  else chrome.tabs.update(tabId, { url: NERDFLIX + "/?device" });
}

// ---- one window: whatever a website or a shortcut opens in a browser window of its own goes where you can leave it ----
const app = async () => (await chrome.windows.getAll({ windowTypes: ["app", "popup"], populate: true })).map(win => win.tabs?.[0]).filter(Boolean).sort((a, b) => a.id - b.id)[0];
chrome.windows.onCreated.addListener(async win => {
  if (win.type !== "normal") return; // sign-in windows are of the type popup, and need to talk to the page that opened them
  const main = await app();
  if (!main) return;
  const [tab] = await chrome.tabs.query({ windowId: win.id });
  const url = tab?.pendingUrl || tab?.url || "";
  if (/^https?:/.test(url)) await chrome.tabs.update(main.id, { url });
  chrome.windows.remove(win.id);
});

// ---- error pages have no home button, so a website that does not open leads straight back ----
const WAIT = chrome.runtime.getURL("wait.html");
chrome.webNavigation.onErrorOccurred.addListener(async ({ tabId, frameId, url, error }) => {
  if (frameId !== 0 || error === "net::ERR_ABORTED" || !/^https?:/.test(url)) return;
  await ready;
  const site = new URL(url);
  // The server may be restarting. The page tries again by itself.
  if (site.origin === HOME) chrome.tabs.update(tabId, { url: WAIT });
  else chrome.tabs.update(tabId, { url: `${NERDFLIX}/?device&unreachable=${encodeURIComponent(site.hostname)}` });
});
