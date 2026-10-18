// Guard for stream URLs that come from provider data (M3U lists): a list must not be able to point the server at
// its own loopback, the cloud metadata address or other hosts on the LAN. Streams on the SAME host as the source the admin
// configured are always fine (a LAN IPTV box). Hostnames also need a DNS check (see livenet.ts).

export function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan") || h === "") return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(":")) { // IPv6 literal
    if (h.startsWith("::ffff:")) return isPrivateHost(h.slice(7));
    return h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  }
  return false;
}

/** Cheap static check; true means "may be fetched" (hostnames still get a DNS check). */
export function streamAllowed(sourceUrl: string, streamUrl: string): boolean {
  let s: URL, u: URL;
  try { s = new URL(sourceUrl); u = new URL(streamUrl); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.hostname === s.hostname) return true;
  return !isPrivateHost(u.hostname);
}
