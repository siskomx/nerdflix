// Prefer DNS-SD, including custom ports. Keep the existing fallback for older servers.
const { isIPv4 } = require("node:net");
const { networkInterfaces } = require("node:os");

/** "192.168.1.0/24" base prefixes of this machine's private IPv4 addresses, e.g. ["192.168.1"]. */
function prefixes(ifaces = networkInterfaces()) {
  const out = new Set();
  for (const list of Object.values(ifaces)) for (const a of list ?? []) if (a.family === "IPv4" && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) out.add(a.address.split(".").slice(0, 3).join("."));
  return [...out];
}

/** Resolves the base URLs ("http://192.168.1.20:8090") that answered like our server. */
async function discover({ ports = [8090, 8080], f = fetch, pre = prefixes(), timeout = 500, parallel = 256, browse = nearby } = {}) {
  const urls = new Set();
  for (const { addresses, port } of await browse().catch(() => [])) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    for (const ip of addresses ?? []) {
      if (urls.size < 16 && isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) urls.add(`http://${ip}:${port}`);
    }
  }
  const advertised = await check([...urls], f, timeout, parallel);
  if (advertised.length) return advertised;
  const legacy = pre.flatMap((p) => Array.from({ length: 254 }, (_, i) => ports.map((port) => `http://${p}.${i + 1}:${port}`)).flat());
  return check(legacy, f, timeout, parallel);
}

async function nearby() {
  const Bonjour = require("bonjour-service");
  const bonjour = new Bonjour({}, () => {});
  // The underlying UDP socket emits an error if another responder owns 5353.
  bonjour.server.mdns.on("error", () => {});
  const services = [];
  try {
    const browser = bonjour.find({ type: "nerdflix", protocol: "tcp" }, (s) => {
      if (services.length < 16) services.push(s);
    });
    await new Promise((resolve) => setTimeout(resolve, 3000));
    browser.stop();
    return services;
  } finally { bonjour.destroy(); }
}

async function check(urls, f, timeout, parallel) {
  const found = []; let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const u = urls[next++];
      try { const r = await f(u + "/api/health", { redirect: "error", signal: AbortSignal.timeout(timeout) }); if (r.ok && (await r.json()).ok === true) found.push(u); } catch { /* nobody there */ }
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  return found.sort();
}

module.exports = { discover, prefixes };
