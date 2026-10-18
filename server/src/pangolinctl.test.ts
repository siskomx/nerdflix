import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setupPangolin } from "./pangolinctl.js";

const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

describe("pangolin setup", () => {
  it("creates site, resource, target and writes connector credentials", async () => {
    const calls: string[] = [], dir = mkdtempSync(join(tmpdir(), "pg-"));
    const f = (async (u: string, init: RequestInit) => {
      const path = u.replace("https://api.pangolin.net/v1", ""); calls.push(`${init.method} ${path}`);
      if (path === "/org/o1/domains") return ok({ domains: [{ domainId: "d1" }] });
      if (path === "/org/o1/site") return ok({ siteId: 7, newtId: "nid", secret: "s'ec" });
      if (path === "/org/o1/public-resource") return ok({ resourceId: 9, fullDomain: "nerdflix.tunneled.to" });
      return ok({});
    }) as unknown as typeof fetch;
    const r = await setupPangolin(f, { apiKey: "k", orgId: "o1", name: "nerdflix", dataDir: dir, target: "server", port: 8080 });
    assert.equal(r.url, "https://nerdflix.tunneled.to");
    assert.ok(calls.includes("PUT /public-resource/9/target"));
    assert.ok(readFileSync(join(dir, "pangolin.env"), "utf8").includes("SITE_SECRET='s'" + String.fromCharCode(92) + "''ec'"));
  });
  it("removes the site again when the resource step fails", async () => {
    const calls: string[] = [];
    const f = (async (u: string, init: RequestInit) => {
      const path = u.replace("https://api.pangolin.net/v1", ""); calls.push(`${init.method} ${path}`);
      if (path.endsWith("/domains")) return ok([{ domainId: "d1" }]);
      if (path.endsWith("/site") ) return ok({ siteId: 7, newtId: "n", secret: "s" });
      return { ok: false, status: 409, json: async () => ({ success: false, message: "taken" }) };
    }) as unknown as typeof fetch;
    await assert.rejects(setupPangolin(f, { apiKey: "k", orgId: "o1", name: "x", dataDir: tmpdir(), target: "server", port: 8080 }), /taken/);
    assert.ok(calls.includes("DELETE /site/7"));
  });
  it("custom domain: adds Pangolin's CNAMEs in Cloudflare, waits for verification, uses the hostname", async () => {
    const calls: string[] = [], cfCreated: any[] = [];
    let polls = 0;
    const f = (async (u: string, init: RequestInit) => {
      if (u.includes("api.cloudflare.com")) {
        const path = u.replace("https://api.cloudflare.com/client/v4", ""); calls.push(`CF ${init.method} ${path}`);
        const cfok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, result }) });
        if (path.startsWith("/zones?name=media.example.com")) return cfok([]);
        if (path.startsWith("/zones?name=example.com")) return cfok([{ id: "Z" }]);
        if (init.method === "POST") { cfCreated.push(JSON.parse(init.body as string)); return cfok({}); }
        return cfok([]);
      }
      const path = u.replace("https://api.pangolin.net/v1", ""); calls.push(`${init.method} ${path}`);
      if (path === "/org/o1/domains") return ok({ domains: polls++ ? [{ domainId: "d2", baseDomain: "media.example.com", verified: true, failed: false }] : [] });
      if (path === "/org/o1/domain") return ok({ domainId: "d2", cnameRecords: [{ baseDomain: "media.example.com", value: "x.cname.pangolin.net" }, { baseDomain: "_acme-challenge.media.example.com", value: "_acme-challenge.x.cname.pangolin.net" }] });
      if (path === "/org/o1/site") return ok({ siteId: 7, newtId: "n", secret: "s" });
      if (path === "/org/o1/public-resource") { assert.equal(JSON.parse(init.body as string).subdomain, null); return ok({ resourceId: 9, fullDomain: "media.example.com" }); }
      return ok({});
    }) as unknown as typeof fetch;
    const r = await setupPangolin(f, { apiKey: "k", orgId: "o1", name: "media", dataDir: mkdtempSync(join(tmpdir(), "pg-")), target: "server", port: 8080, custom: { hostname: "media.example.com", cfToken: "t" }, verifyWaitMs: 20_000 });
    assert.equal(r.url, "https://media.example.com");
    assert.deepEqual(cfCreated.map((c) => [c.name, c.proxied]), [["media.example.com", false], ["_acme-challenge.media.example.com", false]]);
  });
});
