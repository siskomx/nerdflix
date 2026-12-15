import { h, btn, toast } from "./ui.js";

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
  let bookmarks = await session.api("/api/profile/bookmarks").catch(() => null);
  if (!Array.isArray(bookmarks)) return h("p", { class: "note" }, "Browser bookmarks are unavailable for this profile.");
  const list = h("div");
  const name = h("input", { "aria-label": "Bookmark title", maxLength: 200, placeholder: "Title" });
  const addr = h("input", { "aria-label": "Address or search", maxLength: 2000, placeholder: "Address or search" });
  const panel = h("section", { class: "panel" }, h("h1", null, "Browser bookmarks"), list);
  let busy = false;
  function address(value) {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw Error("Enter an http(s) address.");
    return url.href;
  }
  // Anything that is not an address is a search.
  const target = value => { const t = value.trim(); return /^https?:\/\//i.test(t) ? t : /\s|^[^.]*$/.test(t) ? "https://duckduckgo.com/?q=" + encodeURIComponent(t) : "https://" + t; };
  function open(value) {
    try {
      const url = address(target(value));
      if (window.NerdflixBrowser?.open) NerdflixBrowser.open(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) { toast(error.message); }
  }
  async function send(value) {
    try {
      await session.action("/api/profile/tv-open", { method: "POST", body: { url: address(target(value)) } });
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
  function draw() {
    list.replaceChildren(...bookmarks.map((entry, index) =>
      h("div", { class: "setrow wrap" }, btn(entry.t || entry.u, "", () => open(entry.u)),
        btn("Send to TV", "", () => send(entry.u)),
        btn("Remove", "", () => save(items => items.filter((_, i) => i !== index))))));
  }
  panel.append(h("div", { class: "actions" }, window.NerdflixBrowser?.open ? btn("Open browser", "primary", () => NerdflixBrowser.open("https://duckduckgo.com/")) : null, name, addr, btn("Open", "", () => open(addr.value)),
    btn("Bookmark", "primary", () => save(items => [...items, { t: name.value, u: address(addr.value) }])),
    btn("Send to TV", "", () => send(addr.value))));
  draw();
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
