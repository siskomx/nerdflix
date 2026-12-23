// App-shell cache so the installed app opens instantly and shows its chrome offline. API and media are never cached here.
const SHELL_PREFIX = "hmp-shell-";
const V = SHELL_PREFIX + "v36";
const SHELL = ["./", "app.css", "browse.css", "shared/design.json", "app.js", "home.js", "shared/home.json", "api.js", "ui.js", "player.js", "extras.js", "offline.js", "audiofx.js", "viz.js", "zap.js", "eq.js", "avatars.js", "live-ts.js", "tv-favourites.js", "logo.svg", "manifest.webmanifest", "vendor/hls.min.js", "vendor/mpegts.js"];
SHELL.push("combined.css", "combined.js", "combined-source.js", "library-links.js", "library-engine.js", "connect.js", "navigation.js", "profile-state.js", "profile-tools.js",
  "webvideo.js", "local.js", "local.html", "device-library.js", "device-library.css");
self.addEventListener("install", (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith(SHELL_PREFIX) && k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
// network first, always revalidating (Cloudflare rewrites our no-cache into a 4h max-age, which the browser cache would otherwise honour), cache as fallback; only same-origin GETs outside /api
self.addEventListener("fetch", (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/") || u.pathname.startsWith("/offline/")) return;
  e.respondWith(fetch(r.url, { cache: "no-cache" }).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(V).then((c) => c.put(r, copy)); } return res; }).catch(() => caches.open(V).then((c) => c.match(r, { ignoreSearch: true }))));
});
