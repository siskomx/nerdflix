import { h, btn, toast, icon } from "./ui.js";

export async function languagesPanel(session) {
  const stored = await session.api("/api/profile/langs").catch(() => null);
  if (!stored) return null;
  const language = h("input", { "aria-label": "Language codes", placeholder: "en, es", value: stored.langs.join(", ") });
  return h("section", { class: "panel" }, h("h2", null, "Content languages"),
    h("p", { class: "note" }, "Use up to eight two-letter language codes. Choose My languages in a movie or Live TV filter to apply them."),
    h("div", { class: "actions" }, language, btn("Save languages", "primary", async () => {
      try {
        const saved = await session.action("/api/profile/langs", { method: "PUT",
          body: { langs: language.value.toLowerCase().split(/[,\s]+/).filter(Boolean) } });
        if (!session.isCurrent()) return;
        language.value = saved.langs.join(", ");
        toast("Content languages saved");
      } catch (error) { toast(error.message); }
    })));
}

// Asked once per profile on this browser: nothing saved yet means no filter, so offer the choice.
export async function askLangs(session) {
  const me = await session.api("/api/me");
  if (!session.isCurrent() || me.locked !== false || me.profileKids !== false) return;
  const key = "hmp_langAsked_" + me.profile;
  if (localStorage.getItem(key)) return;
  const stored = await session.api("/api/profile/langs");
  if (!session.isCurrent()) return;
  localStorage.setItem(key, "1");
  if (stored.langs.length) return;
  const names = { en: "English", es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese", ja: "Japanese", ko: "Korean" };
  const boxes = Object.entries(names).map(([code, name]) => h("label", null, h("input", { type: "checkbox", value: code }), " " + name));
  const dialog = h("dialog", { class: "panel" }, h("h2", null, "Which languages do you watch?"),
    h("p", { class: "note" }, "Live channels and movies in other languages are hidden when “My languages” is on. Pick none to show everything. Change it later in Settings."),
    h("div", { class: "actions" }, boxes),
    h("div", { class: "actions" }, btn("Done", "primary", async () => {
      const langs = [...dialog.querySelectorAll("input:checked")].map(input => input.value);
      dialog.close(); dialog.remove();
      if (!langs.length || !session.isCurrent()) return;
      try { await session.action("/api/profile/langs", { method: "PUT", body: { langs } }); toast("Content languages saved"); }
      catch (error) { toast(error.message); }
    })));
  document.body.append(dialog);
  dialog.showModal();
}

export async function browserPanel(session) {
  const me = await session.api("/api/me");
  if (me.profileKids !== false || me.locked !== false) {
    return h("p", { class: "note" }, "Switch to an unlocked adult profile to use Browser.");
  }
  const native = !!(window.NerdflixBrowser?.open || window.HmpAndroid?.openBrowser);
  const list = h("div", { class: "browser-marks" });
  let bookmarks = null;
  const name = h("input", { "aria-label": "Bookmark title", maxLength: 200, placeholder: "Bookmark title (optional)" });
  const addr = h("input", { type: "search", autocomplete: "off", enterKeyHint: "go", "aria-label": "Address or search", maxLength: 2000, placeholder: "Address or search" });
  const panel = h("section", { class: "browser-page" }, h("h1", null, "Browser"),
    h("p", { class: "note" }, native ? "Search or open a website inside Nerdflix." : "Websites open in a new tab."));
  let busy = false;
  function address(value) {
    if (!value.trim() || value.length > 2000) throw Error("Enter an address or search.");
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw Error("Enter an http(s) address.");
    return url.href;
  }
  // Anything that is not an address is a search.
  const target = value => { const t = value.trim(); return /^https?:\/\//i.test(t) ? t : /\s|^[^.]*$/.test(t) ? "https://duckduckgo.com/?q=" + encodeURIComponent(t) : "https://" + t; };
  function destination(value) {
    if (!value.trim()) throw Error("Enter an address or search.");
    return address(target(value));
  }
  async function open(value) {
    if (!session.isCurrent()) return;
    try {
      const url = destination(value);
      if (window.NerdflixBrowser?.open) await window.NerdflixBrowser.open(url);
      else if (window.HmpAndroid?.openBrowser) location.href = "hmp-browser://open?url=" + encodeURIComponent(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) { toast(error.message); }
  }
  async function send(value) {
    try {
      await session.action("/api/profile/tv-open", { method: "POST", body: { url: destination(value) } });
      if (session.isCurrent()) toast("Sent to the TV browser");
    } catch (error) { toast(error.message); }
  }
  async function save(change) {
    if (busy || !session.isCurrent()) return;
    busy = true;
    try {
      bookmarks = await session.action("/api/profile/bookmarks", { method: "PUT", body: change(bookmarks) });
      if (session.isCurrent()) draw();
    } catch (error) { toast(error.message); }
    finally { busy = false; }
  }
  const add = btn("Save bookmark", "", () => save(items => {
    const u = destination(addr.value);
    const mark = { t: name.value.trim() || new URL(u).hostname, u };
    return [...items.filter(item => item.u !== u), mark];
  }));
  const sendButton = btn("Send to TV", "", () => send(addr.value));
  function draw() {
    add.disabled = !Array.isArray(bookmarks);
    if (add.disabled) {
      list.replaceChildren(h("p", { class: "note" }, "Bookmarks unavailable."), btn("Retry", "", refresh));
      return;
    }
    list.replaceChildren(...bookmarks.map((entry, index) =>
      h("div", { class: "browser-mark" },
        h("button", { class: "browser-site", onclick: () => open(entry.u) }, icon("globe"),
          h("span", null, entry.t || entry.u, h("small", null, entry.u))),
        btn("Send to TV", "", () => send(entry.u)),
        btn("Remove", "", () => save(items => items.filter((_, i) => i !== index))))));
    if (!bookmarks.length) list.append(h("p", { class: "note" }, "Save a site above to find it on your other devices."));
  }
  async function refresh() {
    bookmarks = await session.api("/api/profile/bookmarks").catch(() => null);
    if (session.isCurrent()) draw();
  }
  add.disabled = true;
  addr.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); open(addr.value); }
  });
  panel.append(h("div", { class: "browser-card" },
    h("div", { class: "browser-query" }, addr, btn(native ? "Open browser" : "Open tab", "primary",
      () => open(addr.value.trim() || "https://duckduckgo.com/"))),
    h("div", { class: "browser-actions" }, name, add, sendButton)),
    h("h2", null, "Bookmarks"), list);
  const changed = () => {
    if (session.isCurrent() && panel.isConnected) void refresh();
  };
  window.addEventListener("nerdflix:bookmarks", changed);
  window.addEventListener("hashchange", () => window.removeEventListener("nerdflix:bookmarks", changed), { once: true });
  void refresh();
  return panel;
}

export async function vpnPanel(session) {
  let state = await session.api("/api/vpn").catch(() => null);
  if (!state) return null;
  const note = h("p", { role: "status", class: "note" });
  const panel = h("section", { class: "panel" }, h("h2", null, "Live TV VPN"), note);
  const render = () => { note.textContent = state.unavailable ? "Wireproxy is unavailable on this host." :
    state.running ? "Connected to " + state.endpoint : state.configured ? "Configured. The tunnel is starting or unavailable." : "No VPN configured."; };
  render();
  if (state.unavailable) return panel;
  const config = h("textarea", { "aria-label": "WireGuard configuration", placeholder: "Paste a WireGuard client configuration", rows: 4, autocomplete: "off", spellcheck: false });
  const call = async (node, method, path = "/api/vpn", body) => {
    node.disabled = true;
    try {
      const result = await session.action(path, { method, body });
      if (!session.isCurrent()) return;
      if (path.endsWith("/test")) {
        note.textContent = [result.ip, result.country].filter(Boolean).join(" · ");
      } else {
        state = result;
        config.value = "";
        render();
      }
    } catch (error) { toast(error.message); }
    finally { node.disabled = false; }
  };
  panel.append(config, h("div", { class: "actions" },
    btn("Save VPN", "primary", e => call(e.currentTarget, "PUT", "/api/vpn", { config: config.value })),
    btn("Test connection", "", e => call(e.currentTarget, "POST", "/api/vpn/test")),
    btn("Remove VPN", "", e => {
      if (confirm("Remove the saved Live TV VPN configuration?")) call(e.currentTarget, "DELETE");
    })));
  return panel;
}
