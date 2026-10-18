import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cf } from "./cloudflare.js";
import { findZone } from "./direct.js";

type Fetch = typeof fetch;
const API = process.env.PANGOLIN_API || "https://api.pangolin.net/v1"; // PANGOLIN_API / PANGOLIN_ENDPOINT point at your own Pangolin server instead of the cloud
export const ENDPOINT = process.env.PANGOLIN_ENDPOINT || "https://app.pangolin.net"; // where the site connector dials in

async function pg(f: Fetch, key: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await f(API + path, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const j = await res.json().catch(() => null) as { success?: boolean; data?: unknown; message?: string } | null;
  if (!res.ok || j?.success === false) throw new Error(`Pangolin ${method} ${path}: ${j?.message || "HTTP " + res.status}`);
  return j?.data ?? j;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Registers `hostname` as a Pangolin CNAME domain, adds the records Pangolin asks for in the Cloudflare zone and waits until Pangolin verifies it. Returns its domainId. */
async function customDomain(f: Fetch, key: string, org: string, hostname: string, cfToken: string, wait: number): Promise<string> {
  const find = async () => {
    const d = await pg(f, key, "GET", `${org}/domains`);
    return (Array.isArray(d) ? d : d?.domains ?? []).find((x: { baseDomain: string }) => x.baseDomain === hostname) as { domainId: string; verified: boolean; failed: boolean } | undefined;
  };
  let dom = await find();
  if (dom?.verified) return dom.domainId;
  let records: { baseDomain: string; value: string }[];
  if (!dom) {
    const c = await pg(f, key, "PUT", `${org}/domain`, { type: "cname", baseDomain: hostname });
    dom = { domainId: c.domainId, verified: false, failed: false }; records = c.cnameRecords ?? [];
  } else records = (await pg(f, key, "GET", `${org}/domain/${dom.domainId}/dns-records`)).filter((r: { recordType: string }) => r.recordType === "CNAME");
  const zone = await findZone(f, cfToken, hostname);
  for (const r of records) {
    const name = r.baseDomain.replace(/\.$/, ""), body = { type: "CNAME", name, content: r.value.replace(/\.$/, ""), proxied: false, ttl: 60 };
    for (const old of await cf(f, cfToken, "GET", `/zones/${zone}/dns_records?name=${name}`)) await cf(f, cfToken, "DELETE", `/zones/${zone}/dns_records/${old.id}`); // the name was ours to point at Pangolin, e.g. a leftover A record
    await cf(f, cfToken, "POST", `/zones/${zone}/dns_records`, body);
  }
  if (dom.failed) await pg(f, key, "POST", `${org}/domain/${dom.domainId}/restart`).catch(() => {});
  for (const end = Date.now() + wait; Date.now() < end; await sleep(5000)) {
    const d = await find();
    if (d?.verified) return d.domainId;
  }
  throw new Error(`Pangolin has not verified ${hostname} yet. The DNS records are in place; try again in a few minutes.`);
}

/**
 * Creates a site, a public HTTP resource on the org's first domain and a target to this server, then drops the connector's
 * credentials in <dataDir>/pangolin.env, which the `pangolin-site` container picks up. The API key is used here only, never stored.
 */
export async function setupPangolin(f: Fetch, o: { apiKey: string; orgId: string; name: string; dataDir: string; target: string; port: number; custom?: { hostname: string; cfToken: string }; verifyWaitMs?: number }): Promise<{ url: string; notes: string[] }> {
  const { apiKey: k, orgId } = o, org = `/org/${encodeURIComponent(orgId)}`, notes: string[] = [];
  let domainId: string;
  if (o.custom) domainId = await customDomain(f, k, org, o.custom.hostname, o.custom.cfToken, o.verifyWaitMs ?? 180_000);
  else {
    const doms = await pg(f, k, "GET", `${org}/domains`);
    const list: { domainId: string }[] = Array.isArray(doms) ? doms : doms?.domains ?? [];
    if (!list[0]) throw new Error("Pangolin: this organization has no domain. Add one (or a provided domain) in the dashboard first.");
    domainId = list[0].domainId;
  }
  const site = await pg(f, k, "PUT", `${org}/site`, { name: o.name, type: "newt" });
  if (!site?.newtId || !site?.secret) throw new Error("Pangolin did not return site credentials");
  try {
    const res = await pg(f, k, "PUT", `${org}/public-resource`, { name: o.name, http: true, domainId, protocol: "tcp", subdomain: o.custom ? null : o.name });
    await pg(f, k, "PUT", `/public-resource/${res.resourceId}/target`, { siteId: site.siteId, ip: o.target, port: o.port, method: "http" });
    // Pangolin's own login is on for new resources and would block the apps, which sign in with their own tokens.
    await pg(f, k, "POST", `/resource/${res.resourceId}`, { sso: false }).catch(() => notes.push("Turn Platform SSO off for this resource in the Pangolin dashboard (Authentication)."));
    const q = (s: string) => `'${String(s).replace(/'/g, "'\\''")}'`;
    writeFileSync(join(o.dataDir, "pangolin.env"), `SITE_ID=${q(site.newtId)}\nSITE_SECRET=${q(site.secret)}\nPANGOLIN_ENDPOINT=${q(ENDPOINT)}\n`, { mode: 0o600 });
    return { url: "https://" + res.fullDomain, notes };
  } catch (e) {
    await pg(f, k, "DELETE", `/site/${site.siteId}`).catch(() => {}); // don't leave an orphan site behind
    throw e;
  }
}
