import { isIPv4 } from "node:net";
import { cf, validHostname } from "./cloudflare.js";

type Fetch = typeof fetch;

/** Public unicast IPv4 only: never publish a private, loopback, link-local, CGNAT (100.64/10), multicast or reserved address. */
export function isPublicIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}

// Plain-text "what is my address" endpoints. They see only our IP. ponytail: router NAT-PMP / STUN probes from the spec come later; two agreeing echoes are enough to start.
export const IP_ECHOES = ["https://api.ipify.org", "https://ipv4.icanhazip.com", "https://checkip.amazonaws.com", "https://1.1.1.1/cdn-cgi/trace", "https://1.0.0.1/cdn-cgi/trace"]; // the last two are IP literals (Cloudflare trace, "ip=..." line), so a DNS blocker that nulls the lookup sites cannot break detection

/** Ask the echoes in turn; trust an address only when two of them agree (one lying or captive-portal answer is ignored). */
export async function detectWanIp(f: Fetch, echoes: string[] = IP_ECHOES): Promise<string> {
  const seen = new Map<string, number>();
  for (const url of echoes) {
    try {
      const text = (await (await f(url, { signal: AbortSignal.timeout(8_000) })).text()).trim(), ip = text.match(/^ip=(.+)$/m)?.[1] ?? text;
      if (!isPublicIPv4(ip)) continue;
      const n = (seen.get(ip) ?? 0) + 1;
      if (n >= 2) return ip;
      seen.set(ip, n);
    } catch { /* try the next one */ }
  }
  throw new Error("could not confirm a public IPv4 address (need two agreeing sources; behind CGNAT or offline?)");
}

/** The Cloudflare zone id holding `hostname` (tries the name, then each parent). */
export async function findZone(f: Fetch, token: string, hostname: string): Promise<string> {
  const parts = hostname.split(".");
  for (let i = 0; i < parts.length - 1; i++) {
    const z = (await cf(f, token, "GET", `/zones?name=${parts.slice(i).join(".")}`))[0];
    if (z) return z.id;
  }
  throw new Error(`Cloudflare: no zone for ${hostname} in this account`);
}

/** Make the DNS-only (grey cloud) A record for `hostname` point at `ip`. Returns true when it changed something. */
export async function setA(f: Fetch, token: string, hostname: string, ip: string): Promise<boolean> {
  if (!validHostname(hostname)) throw new Error("bad hostname");
  if (!isPublicIPv4(ip)) throw new Error("refusing to publish non-public address " + ip);
  const zone = { id: await findZone(f, token, hostname) };
  const want = { type: "A", name: hostname, content: ip, proxied: false, ttl: 60 };
  const old = (await cf(f, token, "GET", `/zones/${zone.id}/dns_records?type=A&name=${hostname}`))[0];
  if (old && old.content === ip && old.proxied === false) return false;
  if (old) await cf(f, token, "PUT", `/zones/${zone.id}/dns_records/${old.id}`, want);
  else await cf(f, token, "POST", `/zones/${zone.id}/dns_records`, want);
  return true;
}

/** Keep `hostname` pointing at this network's current address: once now, then every `everyMs`. Failures are logged, never fatal. */
export function startNameUpdater(f: Fetch, token: string, hostname: string, opts: { everyMs?: number; log?: (m: string) => void } = {}): () => void {
  const log = opts.log ?? console.log;
  let last = "";
  const tick = async () => {
    try {
      const ip = await detectWanIp(f);
      const changed = await setA(f, token, hostname, ip);
      if (changed || ip !== last) log(`direct access: ${hostname} -> ${ip}${changed ? " (record updated)" : ""}`);
      last = ip;
    } catch (e) { console.error("direct access name update failed:", e instanceof Error ? e.message : e); }
  };
  void tick();
  const t = setInterval(() => void tick(), opts.everyMs ?? 3600_000);
  t.unref();
  return () => clearInterval(t);
}
