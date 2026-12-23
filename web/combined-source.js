export default function librarySession() {
  // This closure runs inside the owning origin, including in a Windows player.
  // Only catalog data and results of fixed operations leave this window.
  const token = localStorage.getItem("hmp_token");
  const profile = localStorage.getItem("hmp_profile");
  const origin = location.origin;
  let owner;
  const current = () => token && location.origin === origin &&
    localStorage.getItem("hmp_token") === token && localStorage.getItem("hmp_profile") === profile;
  const validId = (id) => Number.isSafeInteger(id) && id > 0;
  async function get(path, method = "GET", signal) {
    if (!current()) throw Error("Sign in again");
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 4500);
    try {
      const headers = { authorization: "Bearer " + token };
      if (profile) headers["x-profile"] = profile;
      const response = await fetch(origin + path, {
        headers, method, signal: controller.signal, redirect: "error", cache: "no-store",
      });
      if (!response.ok) throw Error(response.status === 401 ? "Sign in again" : "Unavailable");
      return method === "GET" ? await response.json() : true;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }
  function items(rows) {
    return (Array.isArray(rows) ? rows : []).filter(i => i && validId(i.id) &&
      ["movie", "episode", "track"].includes(i.type)).map(i => ({
        id: i.id, type: i.type, title: i.title, artist: i.artist, year: i.year,
        season: i.season, episode: i.episode, tmdbId: i.tmdbId, resolution: i.resolution,
        poster: i.poster, backdrop: i.backdrop, progress: i.progress, presentation: i.presentation,
        nextUp: !!i.nextUp, watchlist: !!i.watchlist,
      }));
  }
  function shows(rows) {
    return (Array.isArray(rows) ? rows : []).filter(i => i && typeof i.key === "string")
      .map(i => ({ type: "show", key: i.key, title: i.title, poster: i.poster, year: i.year, tmdbId: i.tmdbId }));
  }
  async function request(command, signal) {
    try {
      const read = path => get(path, "GET", signal);
      const me = await read("/api/me");
      if (!validId(me.profile) || me.profileKids !== false || me.locked !== false ||
          (me.kind === "admin" && (await read("/api/pin")).set !== false)) {
        return { error: "Requires an unlocked adult profile" };
      }
      if (owner !== undefined && owner !== me.profile) return { error: "Profile changed" };
      if (command.ownerProfile !== undefined && command.ownerProfile !== String(me.profile)) {
        return { error: "Profile changed" };
      }
      owner = me.profile;
      const { op, id, key, keys, query, saved } = command;
      let data, version;
      if (op === "authorize") {
        data = {};
      } else if (op === "home") {
        await globalThis.nerdflixProgressPending;
        const [h, server] = await Promise.all([read("/api/home"),
          read("/api/version").catch(() => ({ version: "" }))]); // servers before 0.2.9 have no version route
        version = server.version;
        data = { resume: items(h.continueWatching), recent: items(h.recentlyAdded),
          movies: items(h.movies), shows: shows(h.shows) };
      } else if (op === "search" && typeof query === "string" && query.trim() && query.length <= 200) {
        const r = await read("/api/search?q=" + encodeURIComponent(query));
        data = { results: [...items(r.items), ...shows(r.shows)] };
      } else if (op === "movies") {
        data = { movies: items((await read("/api/movies")).items) };
      } else if (op === "shows") {
        data = { shows: shows(await read("/api/shows")) };
      } else if (op === "episodes" && Array.isArray(keys) && keys.length <= 20 && keys.every(k => typeof k === "string" && k)) {
        const found = await Promise.all(keys.map(k => read("/api/shows/" + encodeURIComponent(k))));
        data = { results: items(found.flatMap(show => show.seasons.flatMap(season => season.episodes))) };
      } else if (op === "watchlist") {
        data = { saved: items(await read("/api/watchlist")).map(i => ({ ...i, watchlist: true })) };
      } else if (op === "save" && validId(id) && typeof saved === "boolean") {
        await get("/api/watchlist/" + id, saved ? "PUT" : "DELETE");
        data = {};
      } else if (op === "open" && (validId(id) || (typeof key === "string" && key.length > 0))) {
        if (!current()) return { error: "Profile changed" };
        location.hash = validId(id) ? "#/title/" + id : "#/show/" + encodeURIComponent(key);
        data = {};
      } else if (op === "play" && validId(id) && ["resume", "next", "play"].includes(command.action)) {
        const item = await read("/api/media/" + id);
        if (!current()) return { error: "Profile changed" };
        window.dispatchEvent(new CustomEvent("nerdflix:library-play", { detail: { item, action: command.action } }));
        data = {};
      } else return { error: "Unsupported request" };
      return current() ? { data, version, profile: me.profileName, profileId: String(me.profile) } : { error: "Profile changed" };
    } catch (error) {
      return { error: error.message === "Sign in again" ? error.message : "Unavailable" };
    }
  }
  request.authorized = () => !!current() && owner !== undefined;
  return request;
}
