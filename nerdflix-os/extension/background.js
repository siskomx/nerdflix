importScripts("address.js");
const HOME = new URL(NERDFLIX).origin;

// ---- device controls: page.js asks, the bridge program answers ----
let bridge, last = 0;
const waiting = new Map();
function connect() {
  if (bridge) return bridge;
  bridge = chrome.runtime.connectNative("org.nerdflix.os");
  bridge.onMessage.addListener(({ id, ...answer }) => { waiting.get(id)?.(answer); waiting.delete(id); });
  bridge.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message || "The device controls stopped.";
    bridge = null;
    for (const reply of waiting.values()) reply({ error });
    waiting.clear();
  });
  return bridge;
}
chrome.runtime.onMessage.addListener((ask, sender, reply) => {
  if (ask === "home") return void home(sender.tab.id);
  // Only Nerdflix itself, in the window's own page. Never a website, never a frame.
  if (sender.id !== chrome.runtime.id || sender.origin !== HOME || sender.frameId !== 0) return;
  const id = ++last;
  waiting.set(id, reply);
  try { connect().postMessage({ ...ask, id }); } catch (error) { waiting.delete(id); reply({ error: error.message }); }
  return true;
});

// ---- the home button: one Nerdflix, without the sign-in windows a website may have left open ----
async function home(tabId) {
  for (const tab of await chrome.tabs.query({})) if (tab.id !== tabId) chrome.tabs.remove(tab.id);
  chrome.tabs.update(tabId, { url: NERDFLIX + "/?device" });
}

// ---- error pages have no home button, so a website that does not open leads straight back ----
chrome.webNavigation.onErrorOccurred.addListener(({ tabId, frameId, url, error }) => {
  if (frameId !== 0 || error === "net::ERR_ABORTED" || !/^https?:/.test(url)) return;
  const site = new URL(url);
  // The server may be restarting. Try again rather than leaving an error on the screen.
  if (site.origin === HOME) setTimeout(() => chrome.tabs.update(tabId, { url: NERDFLIX + "/?device" }), 2000);
  else chrome.tabs.update(tabId, { url: `${NERDFLIX}/?device&unreachable=${encodeURIComponent(site.hostname)}` });
});
