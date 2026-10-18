// Pure channel-zapping helpers (kept out of player.js so they can be unit-tested).

/** Indexes CH+/CH- cycle through: every channel, or just favourites (plus the current one) when zapping favourites and there are at least two. */
export function zapIndexes(ids, currentId, keyOf, favs, zapFav) {
  const all = ids.map((_, i) => i);
  if (!zapFav || !favs) return all;
  const f = all.filter((i) => favs.has(keyOf(i)) || ids[i] === currentId);
  return f.length > 1 ? f : all;
}

/** Index of the channel typed on the number pad ("241", or "21" for a channel labelled 2.1); -1 when there is none. */
export function channelByNumber(list, typed) {
  if (!typed || !list) return -1;
  return list.findIndex((x) => String(x.number) === String(+typed) || String(x.label || "").replace(/\D/g, "") === typed);
}

/** Guard for overlapping loads: only the newest call is current; a stale load hands what it started (a server session) to `drop`. */
export function loadGuard(state, drop) {
  const seq = state.loadSeq = (state.loadSeq || 0) + 1;
  return {
    current: () => seq === state.loadSeq,
    stale(p) { if (seq === state.loadSeq) return false; drop(p); return true; },
  };
}
