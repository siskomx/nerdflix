const read = (key) => {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(value) ? value : [];
  } catch { return []; }
};
const store = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
};

export async function guideFavourites(session, principal) {
  const profile = principal?.profile;
  const scopedKey = Number.isSafeInteger(profile) && profile > 0 ? `hmp_favs_profile_${profile}` : null;
  let channels = [];
  try {
    channels = await session.api("/api/tv/favs");
    if (scopedKey && session.isCurrent()) store(scopedKey, channels);
  } catch (e) {
    if (scopedKey && e instanceof TypeError && session.isCurrent()) channels = read(scopedKey);
  }
  const favourites = new Set(channels);
  let pending = Promise.resolve();
  const save = (keys = favourites) => {
    const snapshot = [...keys];
    pending = pending.catch(() => {}).then(async () => {
      try {
        await session.action("/api/tv/favs", { method: "PUT", body: snapshot });
      } catch (e) {
        if (scopedKey && e instanceof TypeError && session.isCurrent()) store(scopedKey, snapshot);
        throw e;
      }
      if (scopedKey && session.isCurrent()) store(scopedKey, snapshot);
    });
    return pending;
  };
  let legacy = [];
  if (principal?.root && profile === 1 && !read("hmp_favs_imported").length) {
    legacy = [...new Set([
      ...read("hmp_favs"), ...read("hmp_tvfavs").map((id) => "t" + id),
      ...read("hmp_livefavs").map((id) => "l" + id),
    ].filter((key) => /^[lt]\d+$/.test(key)))];
  }
  const importLegacy = legacy.length ? async () => {
    for (const key of legacy) favourites.add(key);
    await save();
    store("hmp_favs_imported", [profile]);
  } : null;
  return { favourites, save, importLegacy };
}
