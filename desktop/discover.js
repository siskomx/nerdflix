// Finds Nerdflix servers on the local network: asks every address of each /24 for /api/health on the usual ports.
const { networkInterfaces } = require("node:os");

/** "192.168.1.0/24" base prefixes of this machine's private IPv4 addresses, e.g. ["192.168.1"]. */
function prefixes(ifaces = networkInterfaces()) {
  const out = new Set();
  for (const list of Object.values(ifaces)) for (const a of list ?? []) if (a.family === "IPv4" && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) out.add(a.address.split(".").slice(0, 3).join("."));
  return [...out];
}

/** Resolves the base URLs ("http://192.168.1.20:8090") that answered like our server. */
async function discover({ ports = [8090, 8080], f = fetch, pre = prefixes(), timeout = 500, parallel = 256 } = {}) {
  const urls = pre.flatMap((p) => Array.from({ length: 254 }, (_, i) => ports.map((port) => `http://${p}.${i + 1}:${port}`)).flat());
  const found = []; let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const u = urls[next++];
      try { const r = await f(u + "/api/health", { signal: AbortSignal.timeout(timeout) }); if (r.ok && (await r.json()).ok === true) found.push(u); } catch { /* nobody there */ }
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  return found.sort();
}

module.exports = { discover, prefixes };
