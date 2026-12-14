import { bus } from "./api.js";

let owner, look, request;

export const profileLook = () => owner?.isCurrent() ? look : null;

function setLook(session, value) {
  if (owner !== session || !session.isCurrent()) return;
  look = value;
  window.dispatchEvent(new Event("nerdflix:profile-look"));
}

export function loadProfileLook(session) {
  if (owner !== session) {
    owner = session;
    look = null;
    request = session.api("/api/profile/look").then(value => {
      if (value && typeof value.theme === "string") setLook(session, value);
      return profileLook();
    }).catch(() => null);
  }
  return request;
}

export async function updateProfileLook(session, patch) {
  const supported = await loadProfileLook(session);
  if (!supported || !session.isCurrent()) return false;
  const value = await session.action("/api/profile/look", { method: "PUT", body: patch });
  setLook(session, value);
  return true;
}

for (const type of ["tokenchange", "profilechange", "signout"]) bus.addEventListener(type, () => {
  owner = look = request = null;
  window.dispatchEvent(new Event("nerdflix:profile-look"));
});
