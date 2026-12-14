// Offline downloads: files live in the Cache API, a small index (what, how big, when) in localStorage, per profile.
// Quota and expiry are enforced here; the server only builds the file (a 720p copy for video, the original for audio).
import { api, getProfile, getToken } from "./api.js";

const CACHE = "hmp-offline", DAY = 86400_000, EXPIRE_DAYS = 30;
const prof = () => getProfile() || "1";
const key = (id, profile = prof()) => `/offline/${profile}/${id}`;
const idxKey = (profile = prof()) => `hmp_off_${profile}`;
const read = (profile) => { try { return JSON.parse(localStorage.getItem(idxKey(profile)) || "{}"); } catch { return {}; } };
const write = (x, profile) => { try { localStorage.setItem(idxKey(profile), JSON.stringify(x)); } catch { /* storage blocked */ } };

export const supported = () => "caches" in window;
export const quota = () => { try { return Number(localStorage.getItem("hmp_off_quota")) || 2 * 1024 ** 3; } catch { return 2 * 1024 ** 3; } };
export const setQuota = (b) => { try { localStorage.setItem("hmp_off_quota", String(b)); } catch { /* ignore */ } };
export const list = () => Object.values(read()).sort((a, b) => b.saved - a.saved);
export const has = (id) => !!read()[id];
export const used = () => list().reduce((n, e) => n + e.size, 0);

export async function remove(id) {
  const x = read(); delete x[id]; write(x);
  try { await (await caches.open(CACHE)).delete(key(id)); } catch { /* already gone */ }
}

/** Drops downloads older than EXPIRE_DAYS. Cheap; call on startup. */
export async function purgeExpired() {
  for (const e of list()) if (Date.now() - e.saved > EXPIRE_DAYS * DAY) await remove(e.id);
}

/** Downloads one item. `onprogress(fraction | "preparing")`. Throws a readable error on quota/network problems. */
export async function download(item, onprogress = () => {}) {
  if (!supported()) throw new Error("This browser cannot store downloads");
  const profile = prof(), token = getToken();
  const checkOwner = () => {
    if (profile !== prof() || token !== getToken()) throw new Error("Download stopped because the sign-in or profile changed");
  };
  let info, res, renewed = false;
  for (let i = 0; i < 1200; i++) { // video is converted on first ask: poll (up to ~1 h)
    checkOwner();
    info = await api(`/api/media/${item.id}/download`, { method: "POST" });
    if (info.status !== "ready") {
      onprogress("preparing");
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    checkOwner();
    if (used() + info.size > quota()) throw new Error(`Over the download limit (${Math.round(quota() / 1024 ** 3 * 10) / 10} GB). Remove something first.`);
    res = await fetch(info.url);
    if (res.status !== 401 || renewed) break;
    // A server switch can invalidate a signed link while the request is in flight.
    await res.body?.cancel();
    res = undefined;
    renewed = true;
  }
  if (!res) throw new Error("The server is still preparing this file; try again later");
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`);
  // stream through a counter so the button can show progress; the Cache API stores the finished body
  let got = 0;
  const counted = new Response(res.body.pipeThrough(new TransformStream({ transform(c, ctl) { got += c.length; onprogress(got / info.size); ctl.enqueue(c); } })), { headers: { "content-type": res.headers.get("content-type") || "application/octet-stream" } });
  await (await caches.open(CACHE)).put(key(item.id, profile), counted);
  const { id, title, type, season, episode, year, artist, album, poster, duration } = item;
  const x = read(profile); x[item.id] = { id, title, type, season, episode, year, artist, album, poster, duration, size: info.size, saved: Date.now(), ext: info.type }; write(x, profile);
}

/** Object URL for playing a saved file (revoke it when done). */
export async function urlFor(id) {
  const r = await (await caches.open(CACHE)).match(key(id));
  if (!r) throw new Error("This download is gone; remove it and download again");
  return URL.createObjectURL(await r.blob());
}
