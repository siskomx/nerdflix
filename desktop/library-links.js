function webUrl(raw) {
  try {
    const url = new URL(raw);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Invalid or unsupported address. */ }
  return null;
}

function registerLibraryLinks(player, BrowserWindow, openExternal) {
  const contents = player.webContents;
  const approvals = new Map();
  const preventRedirect = origin => (event, url) => {
    if (webUrl(event.url ?? url)?.origin !== origin) event.preventDefault();
  };

  // A cross-origin opener can send messages but cannot take over the player window.
  const protectPlayer = (event, url) => {
    if (approvals.size) preventRedirect(webUrl(contents.getURL())?.origin)(event, url);
  };
  contents.on("will-navigate", protectPlayer);
  contents.on("will-redirect", protectPlayer);
  contents.on("did-navigate", () => {
    // A new document cannot use the previous player's message channels.
    for (const window of approvals.values()) window.destroy();
  });

  contents.setWindowOpenHandler(({ url, frameName, features, postBody }) => {
    const target = webUrl(url);
    const opener = webUrl(contents.getURL());
    const isApproval = target?.pathname === "/" && !target.search && target.hash === "#/link-library";
    if (isApproval) {
      const named = /^nerdflix-library-link-[1-9]\d*$/.test(frameName);
      const legacy = !frameName || frameName === "_blank";
      if (!opener || target.origin === opener.origin || features || postBody ||
          (!named && !legacy) || approvals.size >= 7 || approvals.has(target.origin)) {
        return { action: "deny" };
      }
      return {
        action: "allow",
        createWindow(options) {
          const window = new BrowserWindow({
            ...options,
            title: "Connect a Nerdflix library",
            parent: player,
            autoHideMenuBar: true,
            width: 680,
            height: 580,
            backgroundColor: "#0d0d0d",
            webPreferences: {
              ...options.webPreferences,
              preload: undefined,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
              webviewTag: false,
            },
          });
          approvals.set(target.origin, window);
          window.on("closed", () => approvals.delete(target.origin));
          window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          const restrictOrigin = preventRedirect(target.origin);
          window.webContents.on("will-navigate", restrictOrigin);
          window.webContents.on("will-redirect", restrictOrigin);
          return window.webContents;
        },
      };
    }
    if (target) openExternal(target.href);
    return { action: "deny" };
  });
}

module.exports = { registerLibraryLinks };
