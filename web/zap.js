// Pure channel-zapping helpers (kept out of player.js so they can be unit-tested).

// Use distinct prefixes so even channels grouped as "all" or "favs" work.
export function zapModes(list, favs) {
  const groups = new Set((list ?? []).map((c) => c.group).filter((g) => g?.trim()));
  return ["all", ...(favs?.size ? ["favs"] : []), ...Array.from(groups, (g) => "group:" + g)];
}

/** Always include the current channel. Fall back to all if there's nowhere else to go. */
export function zapIndexes(ids, currentId, keyOf, favs, mode, list) {
  const all = ids.map((_, i) => i);
  if (mode === "all") return all;
  const selected = all.filter((i) => ids[i] === currentId ||
    (mode === "favs" ? favs?.has(keyOf(i)) : list?.[i]?.group === mode.slice(6)));
  return selected.length > 1 ? selected : all;
}

/** Index of the channel typed on the number pad ("241", or "21" for a channel labelled 2.1); -1 when there is none. */
export function channelByNumber(list, typed, previousId) {
  if (!typed || !list) return -1;
  if (typed === "0" && previousId != null) {
    const previous = list.findIndex((x) => x.id === previousId);
    if (previous >= 0) return previous;
  }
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
