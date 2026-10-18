import { randomBytes } from "node:crypto";

type Fetch = typeof fetch;
const API = "https://api.cloudflare.com/client/v4";

export const validHostname = (h: unknown): h is string => typeof h === "string" && h.length <= 253 && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(h);

export async function cf(f: Fetch, token: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await f(API + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const j = await res.json().catch(() => null) as { success?: boolean; result?: unknown; errors?: { message: string }[] } | null;
  if (!res.ok || !j?.success) throw new Error("Cloudflare: " + (j?.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`));
  return j.result;
}

/**
 * Point `hostname` (a domain in your Cloudflare account) at this server: finds the zone, creates a tunnel, routes the hostname to
 * http://localhost:<port> and adds the DNS record. Returns the tunnel token to run `cloudflared` with. The API token is used here only.
 */
export async function setupDomain(f: Fetch, apiToken: string, hostname: string, port: number): Promise<{ token: string; tunnelId: string }> {
  const parts = hostname.split(".");
  let zone: { id: string; account: { id: string } } | undefined;
  for (let i = 0; i < parts.length - 1 && !zone; i++) zone = (await cf(f, apiToken, "GET", `/zones?name=${parts.slice(i).join(".")}`))[0];
  if (!zone) throw new Error(`Cloudflare: no zone for ${hostname} in this account. Add the domain to Cloudflare first.`);
  const acct = zone.account.id;
  const tunnel = await cf(f, apiToken, "POST", `/accounts/${acct}/cfd_tunnel`, { name: "nerdflix-" + randomBytes(3).toString("hex"), config_src: "cloudflare", tunnel_secret: randomBytes(32).toString("base64") });
  await cf(f, apiToken, "PUT", `/accounts/${acct}/cfd_tunnel/${tunnel.id}/configurations`, { config: { ingress: [{ hostname, service: `http://localhost:${port}` }, { service: "http_status:404" }] } });
  const record = { type: "CNAME", name: hostname, content: `${tunnel.id}.cfargotunnel.com`, proxied: true };
  const old = (await cf(f, apiToken, "GET", `/zones/${zone.id}/dns_records?name=${hostname}`))[0];
  if (old) await cf(f, apiToken, "PUT", `/zones/${zone.id}/dns_records/${old.id}`, record); // ponytail: replaces whatever record the name had, the admin asked for this hostname
  else await cf(f, apiToken, "POST", `/zones/${zone.id}/dns_records`, record);
  const token = await cf(f, apiToken, "GET", `/accounts/${acct}/cfd_tunnel/${tunnel.id}/token`);
  return { token, tunnelId: tunnel.id };
}
