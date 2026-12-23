// New episodes and air dates, thumbs, added subtitles, and joining a "watch together" room.
import { captureSession, epLabel, getToken, img } from "./api.js";
import { btn, card, empty, h, icon, rail, toast } from "./ui.js";

// ---- new-episode bell ----
let bellTimer = 0;
export async function checkAlerts(session) {
  clearInterval(bellTimer);
  bellTimer = setInterval(() => void checkAlerts(captureSession()), 30 * 60_000);
  if (!getToken()) return;
  const found = await session.api("/api/alerts").catch(() => null);
  if (session.isCurrent()) drawBell(found?.items?.length ?? 0);
}
function drawBell(count) {
  document.getElementById("alerts")?.remove();
  if (count) document.getElementById("profile-slot").prepend(h("a", { id: "alerts", href: "#/upcoming", title: "New episodes", "aria-label": `${count} new episode${count === 1 ? "" : "s"}` }, icon("bell", 22), h("b", null, count > 99 ? "99+" : count)));
}

// ---- upcoming ----
const airDate = (date) => new Date(date + "T12:00:00"); // noon, so a time zone cannot move the day
export async function upcoming(session, play) {
  const [d, news] = await Promise.all([session.api("/api/upcoming"), session.api("/api/alerts").catch(() => ({ items: [] }))]);
  if (news.items.length) void session.api("/api/alerts/seen", { method: "POST", body: { now: news.now } }).then(() => session.isCurrent() && drawBell(0)).catch(() => {});
  const today = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD in local time
  const row = (e) => h("a", { class: "ep", href: "#/show/" + encodeURIComponent(e.key) },
    h("span", { class: "en" }, airDate(e.date).toLocaleDateString(undefined, { month: "short", day: "numeric" })),
    h("span", { class: "et" }, h("b", null, e.title), h("small", null, [epLabel(e), e.name].filter(Boolean).join(" · "))),
    h("span", { class: "ed" }, e.date > today ? airDate(e.date).toLocaleDateString(undefined, { weekday: "long" }) : e.have ? "In your library" : "Not in your library"));
  const section = (title, list) => list.length ? h("section", null, h("h2", { class: "sec" }, title), h("div", { class: "eps" }, list.map(row))) : null;
  const next = d.items.filter((e) => e.date >= today);
  const past = d.items.filter((e) => e.date < today && !e.have && airDate(e.date) > Date.now() - 30 * 86400_000).reverse();
  return h("div", null, h("h1", null, "Upcoming"),
    d.refreshing ? h("p", { class: "note" }, "Air dates are being updated. Open this page again in a minute for the latest.") : null,
    !d.ready ? h("p", { class: "note" }, "Air dates need a TMDB key. An admin can add one in Settings, Advanced.") : null,
    rail("New episodes", news.items), section("Coming up", next), section("Aired in the last month and missing here", past),
    !next.length && !past.length && !news.items.length ? empty("Nothing scheduled.", "Air dates of the shows in your library appear here.", "tv") : null);
}

// ---- thumbs ----
export function voteButtons(id, vote = 0, session = captureSession()) {
  const box = h("span", { class: "votes" });
  const draw = () => box.replaceChildren(...[[1, "up", "Like"], [-1, "down", "Not for me"]].map(([value, name, label]) =>
    h("button", { class: "btn" + (vote === value ? " on" : ""), type: "button", title: label, "aria-label": label, "aria-pressed": String(vote === value), onclick: async () => {
      try {
        vote = (await session.action(`/api/media/${id}/rating`, { method: "PUT", body: { vote: vote === value ? 0 : value } })).vote;
        draw();
        toast(vote > 0 ? "You will see more like this" : vote < 0 ? "Suggestions leave this out" : "Rating removed");
      } catch (e) { toast(e.message); }
    } }, icon(name, 18))));
  draw();
  return box;
}

// ---- subtitles ----
export function subtitleDialog(d, session, added) {
  const lang = h("input", { value: (navigator.language || "en").slice(0, 2).toLowerCase(), maxLength: 8, size: 4, "aria-label": "Language code" });
  const file = h("input", { type: "file", accept: ".srt,.vtt", "aria-label": "Subtitle file" });
  const list = h("div", { class: "eps" });
  const status = h("p", { class: "note", role: "status" });
  const save = async (body) => {
    status.textContent = "Adding…";
    try {
      const { index } = await session.action(`/api/media/${d.id}/captions`, { method: "POST", body: { lang: lang.value.trim(), ...body } });
      dlg.close(); toast("Subtitles added"); added?.(index);
    } catch (e) { status.textContent = e.message; }
  };
  const search = async () => {
    status.textContent = "Searching…"; list.replaceChildren();
    try {
      const found = await session.action(`/api/media/${d.id}/captions?lang=${encodeURIComponent(lang.value.trim())}`);
      status.textContent = found.length ? "" : "Nothing found in this language.";
      list.replaceChildren(...found.map((s) => h("button", { class: "ep", type: "button", onclick: () => save({ file: s.file, lang: s.lang.toLowerCase(), name: s.name?.slice(0, 80) }) },
        h("span", { class: "et" }, s.name || "Untitled"), h("span", { class: "ed" }, [s.sdh && "for deaf and hard of hearing", `${s.downloads ?? 0} downloads`].filter(Boolean).join(" · ")))));
    } catch (e) { status.textContent = e.message; }
  };
  file.onchange = async () => {
    const chosen = file.files[0];
    if (!chosen) return;
    if (chosen.size > 4 << 20) { status.textContent = "This file is too large."; return; }
    const bytes = await chosen.arrayBuffer();
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { text = new TextDecoder("windows-1252").decode(bytes); }
    await save({ text, name: chosen.name.slice(0, 80) });
    file.value = "";
  };
  const mine = (d.subtitles ?? []).filter((s) => s.added);
  const dlg = h("dialog", { class: "editdlg" }, h("h2", null, `Subtitles for ${d.title}${d.season != null ? " · " + epLabel(d) : ""}`),
    h("label", null, "Language", lang), h("div", { class: "row" }, btn("Search OpenSubtitles", "primary", search)),
    h("label", null, "Or choose an .srt or .vtt file", file), status, list,
    mine.length ? h("div", { class: "eps" }, mine.map((s) => h("div", { class: "ep" }, h("span", { class: "et" }, [s.lang?.toUpperCase(), s.title].filter(Boolean).join(" · ")),
      btn("Remove", "pill", async (e) => { const row = e.currentTarget.closest(".ep"); try { await session.action(`/api/media/${d.id}/captions/${s.index}`, { method: "DELETE" }); row.remove(); } catch (x) { status.textContent = x.message; } })))) : null,
    h("div", { class: "row" }, btn("Close", "", () => dlg.close())));
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
}

export function subtitleProviderPanel(state, session) {
  const field = (label, type, value = "") => h("input", { type, value, placeholder: label, "aria-label": "OpenSubtitles " + label, autocomplete: "off" });
  const key = field("API key", "password"), user = field("username", "text", state.username), pass = field("password", "password");
  return h("section", { class: "panel" }, h("h2", { class: "sec" }, "OpenSubtitles"),
    h("p", { class: "note" }, "Search and add subtitles from a title's menu. This needs your own free opensubtitles.com account and an API key from its consumers page. They stay on this server and are not shown again."),
    h("p", { class: "note" }, state.ready ? "Set up." : "Not set up."),
    h("form", { class: "actions", onsubmit: async (e) => {
      e.preventDefault();
      try { await session.action("/api/captions/provider", { method: "PUT", body: { apiKey: key.value, username: user.value, password: pass.value } }); key.value = pass.value = ""; toast("Saved"); } catch (x) { toast(x.message); }
    } }, key, user, pass, h("button", { class: "btn primary", type: "submit" }, "Save")));
}

// ---- watch together ----
export async function joinTogether(code, session, player) {
  const ask = h("input", { placeholder: "Code", maxLength: 8, autocomplete: "off", "aria-label": "Room code" });
  if (!code) return h("section", { class: "panel" }, h("h1", null, "Watch together"),
    h("p", { class: "note" }, "To start, play a film or episode and choose Watch together in the player's settings. To join, enter the code."),
    h("form", { class: "actions", onsubmit: (e) => { e.preventDefault(); if (ask.value.trim()) location.hash = "#/together/" + encodeURIComponent(ask.value.trim().toUpperCase()); } }, ask, h("button", { class: "btn primary", type: "submit" }, "Continue")));
  const path = "/api/together/" + encodeURIComponent(code);
  let room;
  try { room = await session.api(path); } catch (e) { return empty("You cannot join.", e.status === 404 ? "The room has ended, or your profile does not have this title." : e.message, "tv"); }
  const item = await session.api("/api/media/" + room.mediaId);
  return h("section", { class: "panel" }, h("h1", null, "Watch together"), card(item),
    h("p", { class: "note" }, room.members.length ? "Watching: " + room.members.join(", ") : "Nobody is watching right now."),
    // Browsers only start sound after a press, so joining needs one.
    h("div", { class: "actions" }, btn("Join", "primary", async () => { try { await player.joinRoom(await session.api(path), session); } catch (e) { toast(e.message); } }, "play")));
}
