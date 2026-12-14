// Token storage, authenticated fetch, small formatting helpers.
let token = null;
let tokenVersion = 0, session = null;
try { token = localStorage.getItem("hmp_token"); } catch { /* storage blocked: stay signed in for this tab only */ }

export const getToken = () => token;
export function setToken(t) {
  const changed = token !== t;
  if (changed) tokenVersion++;
  token = t;
  try { t ? localStorage.setItem("hmp_token", t) : localStorage.removeItem("hmp_token"); } catch { /* ignore */ }
  if (changed) {
    session = null;
    bus.dispatchEvent(new Event("tokenchange"));
  }
}

// Admin only: browse as another profile (sent as X-Profile, ignored by the server for device tokens).
let profile = null, selectionVersion = 0;
try { profile = localStorage.getItem("hmp_profile"); } catch { /* ignore */ }
export const getProfile = () => profile;
export function setProfile(id) {
  const next = id && String(id) !== "1" ? String(id) : null;
  const changed = profile !== next;
  if (changed) selectionVersion++;
  profile = next;
  try { profile ? localStorage.setItem("hmp_profile", profile) : localStorage.removeItem("hmp_profile"); } catch { /* ignore */ }
  if (changed) bus.dispatchEvent(new Event("profilechange"));
}

export const bus = new EventTarget();

export function api(path, options) {
  return request(path, options, token, profile, tokenVersion);
}

/** Capture the credentials of this browser origin and profile for an in-flight action. */
export function captureSession() {
  const origin = location.origin;
  if (session?.isCurrent()) return session;
  const credential = token, selectedProfile = profile, version = tokenVersion, selection = selectionVersion;
  const url = (path) => {
    const target = new URL(path, origin);
    if (target.origin !== origin || target.username || target.password) throw new Error("Unexpected server address");
    return target.href;
  };
  const isCurrent = () => version === tokenVersion && selection === selectionVersion && location.origin === origin;
  const call = async (path, options) => {
    if (version !== tokenVersion) throw new Error("The sign-in changed");
    const data = await request(url(path), options, credential, selectedProfile, version, "error", selection);
    if (version !== tokenVersion) throw new Error("The sign-in changed");
    return data;
  };
  session = Object.freeze({
    origin, profile: selectedProfile, url,
    isCurrent, api: call,
    async action(path, options) {
      if (!isCurrent()) throw new Error("The selected library or profile changed");
      return call(path, options);
    },
  });
  return session;
}

async function request(path, { method = "GET", body, keepalive, signal } = {}, credential, selectedProfile, version, redirect, selection = selectionVersion) {
  const res = await fetch(path, {
    method,
    keepalive,
    signal,
    redirect,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(credential ? { authorization: "Bearer " + credential } : {}), ...(selectedProfile ? { "x-profile": selectedProfile } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch(error => {
    if (error instanceof TypeError && !signal?.aborted && credential &&
        version === tokenVersion && selection === selectionVersion && selectedProfile === profile) bus.dispatchEvent(new Event("offline"));
    throw error;
  });
  if (res.status === 401 && credential && version === tokenVersion && selection === selectionVersion && selectedProfile === profile) {
    setToken(null); bus.dispatchEvent(new Event("signout")); throw new Error("Signed out");
  }
  if (!res.ok) {
    let msg = `Error ${res.status}`;
    try { msg = (await res.json()).error || msg; } catch { /* no body */ }
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return res.status === 204 ? null : res.json();
}

/** TMDB image through the server cache. `p` looks like "/abc123.jpg". */
export const img = (p, size = "w342") => (p ? `/api/img/${size}/${p.replace(/^\//, "")}` : null);

export function fmtDur(sec) {
  if (!sec || sec < 1) return "";
  const m = Math.round(sec / 60), h = Math.floor(m / 60);
  return h ? `${h}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
}

export function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

export function fmtBytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i > 2 ? 1 : 0)} ${u[i]}`;
}

export const epLabel = (i) => (i.season != null ? `S${String(i.season).padStart(2, "0")}E${String(i.episode).padStart(2, "0")}` : "");
export const langName = (code) => { try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code; } catch { return code; } };
