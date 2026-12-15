// This function is evaluated only in the signed-in Nerdflix player. No credential or
// profile identifier is passed to the browser window or the page it displays.
(async function profileBookmarks({ op, url, title, scope, index }) {
  try {
    const { captureSession } = await import(new URL("/api.js", location.origin).href);
    const session = captureSession();
    const viewer = await session.api("/api/me");
    if (!session.isCurrent() || viewer.locked !== false || viewer.profileKids !== false)
      return { error: "Open an unlocked adult profile in Nerdflix." };

    // Reopening a library or changing profiles invalidates any outstanding menu.
    const slot = Symbol.for("nerdflix.bookmarkSession");
    let state = window[slot];
    if (!state || state.session !== session || state.profile !== viewer.profile) {
      state = { session, profile: viewer.profile, key: Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-") };
      window[slot] = state;
    }
    if (op !== "list" && scope !== state.key) return { error: "Profile changed. Reopen Bookmarks." };
    const safe = text => {
      const parsed = new URL(text);
      if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.href.length > 2000)
        throw Error("Invalid address");
      return parsed.href;
    };
    let marks = await session.api("/api/profile/bookmarks");
    if (!session.isCurrent() || !Array.isArray(marks)) throw Error("Unavailable");
    if (op === "open") {
      const entry = marks[index];
      if (!entry || entry.u !== url) return { error: "Bookmarks changed. Reopen the list." };
      return { navigate: safe(entry.u) };
    }
    if (op === "send") {
      await session.action("/api/profile/tv-open", { method: "POST", body: { url: safe(url) } });
      return { message: "Sent to the TV browser." };
    }
    if (op === "save" || op === "remove") {
      const u = safe(url);
      const keep = marks.filter(mark => mark.u !== u);
      if (op === "save") {
        if (keep.length >= 200) return { error: "Remove a bookmark before saving another." };
        keep.push({ t: (title || new URL(u).hostname).trim().slice(0, 200), u });
      }
      marks = await session.action("/api/profile/bookmarks", { method: "PUT", body: keep });
      if (session.isCurrent()) window.dispatchEvent(new Event("nerdflix:bookmarks"));
    }
    if (!session.isCurrent()) throw Error("Profile changed");
    return { scope: state.key, profile: viewer.profileName || "My profile",
      marks: marks.map(({ t, u }) => ({ t: String(t || u), u: safe(u) })) };
  } catch {
    return { error: "Could not access bookmarks. Check the signed-in library." };
  }
})
