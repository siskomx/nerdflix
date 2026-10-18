// Endpoint ladder: the server may be reachable at several addresses (LAN, public name). Try them in order, remember the one that worked.
const uniq = (l) => [...new Set(l.filter(Boolean))];

/** First address whose /api/health answers like our server, or undefined. The list order is the preference (last good first). */
async function pickEndpoint(urls, { f = fetch, timeout = 2500 } = {}) {
  for (const u of uniq(urls)) {
    try { const r = await f(u + "/api/health", { signal: AbortSignal.timeout(timeout) }); if (r.ok && (await r.json()).ok === true) return u; } catch { /* next rung */ }
  }
}

/** Saved config with `good` as the primary address and every other known address kept as fallback. */
function remember(cfg, good, known = []) {
  const all = uniq([good, cfg.url, ...(cfg.alt ?? []), ...known]);
  return { ...cfg, url: good, alt: all.filter((u) => u !== good) };
}

/** Addresses the server advertises (/api/endpoints): only well-formed http(s) origins are kept. */
function advertised(j) {
  return [j?.lan, j?.direct].flatMap((u) => { try { const p = new URL(u); return /^https?:$/.test(p.protocol) ? [p.origin] : []; } catch { return []; } });
}

module.exports = { pickEndpoint, remember, advertised };
