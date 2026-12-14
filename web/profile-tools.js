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

export async function browserPanel(session) {
  let bookmarks = await session.api("/api/profile/bookmarks").catch(() => null);
  if (!Array.isArray(bookmarks)) return h("p", { class: "note" }, "Browser bookmarks are unavailable for this profile.");
  const list = h("div");
  const name = h("input", { "aria-label": "Bookmark title", maxLength: 200, placeholder: "Title" });
  const addr = h("input", { "aria-label": "Website address", maxLength: 2000, type: "url", placeholder: "https://example.com" });
  const panel = h("section", { class: "panel" }, h("h1", null, "Browser"), list);
  let busy = false;
  function address(value) {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw Error("Enter an http(s) address.");
    return url.href;
  }
  function open(value) {
    try {
      const url = address(value);
      if (window.NerdflixBrowser?.open) NerdflixBrowser.open(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) { toast(error.message); }
  }
  async function send(value) {
    try {
      await session.action("/api/profile/tv-open", { method: "POST", body: { url: address(value) } });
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
  panel.append(h("div", { class: "actions" }, name, addr, btn("Open", "", () => open(addr.value)),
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
    }),
    btn("Check live channels", "", async e => {
      e.currentTarget.disabled = true;
      try { await session.action("/api/live/check", { method: "POST" }); note.textContent = "Checking enabled playlist channels."; }
      catch (error) { toast(error.message); }
      finally { e.target.disabled = false; }
    })));
  return panel;
}
