// Error pages have no home button, so a website that does not open leads straight back to Nerdflix.
// install.sh writes the address into NERDFLIX.
const NERDFLIX = "@NERDFLIX_URL@";
chrome.webNavigation.onErrorOccurred.addListener(({ tabId, frameId, url, error }) => {
  if (frameId !== 0 || error === "net::ERR_ABORTED" || !/^https?:/.test(url)) return;
  const site = new URL(url);
  if (site.origin === new URL(NERDFLIX).origin) return;
  chrome.tabs.update(tabId, { url: `${NERDFLIX}/?device&unreachable=${encodeURIComponent(site.hostname)}` });
});
