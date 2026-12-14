// Offline downloads: files live in the Cache API, a small index (what, how big, when) in localStorage, per profile.
// Quota and expiry are enforced here; the server only builds the file (a 720p copy for video, the original for audio).
import { bus, captureSession, getToken } from "./api.js";

const CACHE = "hmp-offline-v2", BINDING = "hmp_offline_owner", DAY = 86400_000, EXPIRE_DAYS = 30;
let verified = null;
const itemKey = ({ type, id }) => `${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
const key = (item, profile) => `/offline/v2/${profile}/${itemKey(item)}`;
const idxKey = (profile) => `hmp_off_v2_${profile}`;
const read = (profile) => { try { return profile ? JSON.parse(localStorage.getItem(idxKey(profile)) || "{}") : {}; } catch { return {}; } };
const write = (x, profile) => { try { localStorage.setItem(idxKey(profile), JSON.stringify(x)); } catch { /* storage blocked */ } };

export const supported = () => "caches" in window && !!globalThis.crypto?.subtle;
export const currentOwner = (session = captureSession()) =>
  verified?.session === session && session.isCurrent() ? verified : null;

async function credentialHash() {
  const token = getToken();
  if (!supported() || !token) return null;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function confirmProfile(session = captureSession(), account) {
  if (!session.isCurrent()) return null;
  const hash = await credentialHash();
  if (!hash || !session.isCurrent()) return null;
  const principal = account ?? await session.api("/api/me");
  if (!session.isCurrent() || !Number.isSafeInteger(principal?.profile) || principal.profile < 1) return null;
  const profile = String(principal.profile);
  verified = Object.freeze({ session, profile });
  try { localStorage.setItem(BINDING, JSON.stringify({ hash, selection: session.profile, profile })); }
  catch { /* Local playback works for this tab while it is signed in. */ }
  return verified;
}

/** Restore only a profile that this credential previously verified on this origin. */
export async function restoreProfile(session = captureSession()) {
  try {
    const saved = JSON.parse(localStorage.getItem(BINDING) || "null");
    const hash = await credentialHash();
    if (hash && session.isCurrent() && saved?.hash === hash && saved.selection === session.profile
        && /^[1-9]\d*$/.test(saved.profile)) {
      verified = Object.freeze({ session, profile: saved.profile });
      return verified;
    }
  } catch { /* No saved proof of the active profile. */ }
  return null;
}

export const quota = () => { try { return Number(localStorage.getItem("hmp_off_quota")) || 2 * 1024 ** 3; } catch { return 2 * 1024 ** 3; } };
export const setQuota = (b) => { try { localStorage.setItem("hmp_off_quota", String(b)); } catch { /* ignore */ } };
export const list = (owner = currentOwner()) => Object.values(read(owner?.profile)).sort((a, b) => b.saved - a.saved);
export const has = (item, owner = currentOwner()) => !!read(owner?.profile)[itemKey(item)];
export const used = (owner = currentOwner()) => list(owner).reduce((n, e) => n + e.size, 0);

export async function remove(item, owner = currentOwner()) {
  if (!owner?.session.isCurrent()) return;
  const x = read(owner.profile); delete x[itemKey(item)]; write(x, owner.profile);
  try { await (await caches.open(CACHE)).delete(key(item, owner.profile)); } catch { /* already gone */ }
}

/** Drops downloads older than EXPIRE_DAYS. Cheap; call on startup. */
export async function purgeExpired() {
  const owner = currentOwner();
  if (!owner) return;
  for (const e of list(owner)) if (Date.now() - e.saved > EXPIRE_DAYS * DAY) await remove(e, owner);
}

/** Downloads one item. `onprogress(fraction | "preparing")`. Throws a readable error on quota/network problems. */
export async function download(item, onprogress = () => {}, owner = currentOwner()) {
  if (!supported()) throw new Error("This browser cannot store downloads");
  if (!owner) throw new Error("Sign in online to verify your download profile");
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Download stopped because the sign-in or profile changed"));
  bus.addEventListener("tokenchange", cancel);
  bus.addEventListener("profilechange", cancel);
  try {
    await saveDownload(item, onprogress, owner, controller.signal);
  } finally {
    bus.removeEventListener("tokenchange", cancel);
    bus.removeEventListener("profilechange", cancel);
  }
}

async function saveDownload(item, onprogress, owner, signal) {
  const { profile, session } = owner;
  const checkOwner = () => {
    if (currentOwner(session) !== owner) throw new Error("Download stopped because the sign-in or profile changed");
    signal.throwIfAborted();
  };
  const checkAssignment = async () => {
    const principal = await session.api("/api/me", { signal });
    checkOwner();
    if (String(principal?.profile) !== profile) {
      verified = null;
      try { localStorage.removeItem(BINDING); } catch { /* storage blocked */ }
      throw new Error("Download stopped because the assigned profile changed");
    }
  };
  checkOwner();
  await checkAssignment();
  let info, res, renewed = false;
  for (let i = 0; i < 1200; i++) { // video is converted on first ask: poll (up to ~1 h)
    checkOwner();
    info = await session.api(`/api/media/${item.id}/download`, { method: "POST", signal });
    if (info.status !== "ready") {
      onprogress("preparing");
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    await checkAssignment();
    if (used(owner) + info.size > quota()) throw new Error(`Over the download limit (${Math.round(quota() / 1024 ** 3 * 10) / 10} GB). Remove something first.`);
    res = await fetch(session.url(info.url), { redirect: "error", signal });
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
  const counted = new Response(res.body.pipeThrough(new TransformStream({
    transform(c, ctl) {
      checkOwner();
      got += c.length;
      onprogress(got / info.size);
      ctl.enqueue(c);
    },
    flush() { checkOwner(); },
  })), { headers: { "content-type": res.headers.get("content-type") || "application/octet-stream" } });
  try {
    await (await caches.open(CACHE)).put(key(item, profile), counted);
  } catch (error) {
    checkOwner();
    throw error;
  }
  const { id, title, type, season, episode, year, artist, album, poster, duration } = item;
  const x = read(profile); x[itemKey(item)] = { id, title, type, season, episode, year, artist, album, poster, duration, size: info.size, saved: Date.now(), ext: info.type }; write(x, profile);
}

/** Object URL for playing a saved file (revoke it when done). */
export async function urlFor(item, owner = currentOwner()) {
  if (!owner) throw new Error("Sign in online to verify your download profile");
  const r = await (await caches.open(CACHE)).match(key(item, owner.profile));
  if (!r) throw new Error("This download is gone; remove it and download again");
  return URL.createObjectURL(await r.blob());
}
