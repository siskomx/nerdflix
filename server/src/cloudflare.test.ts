import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setupDomain, validHostname } from "./cloudflare.js";

describe("cloudflare domain setup", () => {
  it("validates hostnames", () => {
    for (const ok of ["media.example.com", "a.b.example.co.uk"]) assert.ok(validHostname(ok), ok);
    for (const bad of ["example", "http://x.com", "a b.com", "-a.com", "", 5]) assert.ok(!validHostname(bad), String(bad));
  });

  it("finds the zone from a parent domain, makes the tunnel, routes the host, writes DNS, returns the token", async () => {
    const calls: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.cloudflare.com/client/v4", "");
      calls.push(`${init.method} ${path}`);
      assert.equal((init.headers as Record<string, string>).authorization, "Bearer tok_tok_tok_tok_tok_tok");
      const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, result }) });
      if (path === "/zones?name=media.example.com") return ok([]);
      if (path === "/zones?name=example.com") return ok([{ id: "Z1", account: { id: "A1" } }]);
      if (path === "/accounts/A1/cfd_tunnel") return ok({ id: "T1" });
      if (path === "/accounts/A1/cfd_tunnel/T1/configurations") {
        assert.deepEqual(JSON.parse(init.body as string).config.ingress[0], { hostname: "media.example.com", service: "http://localhost:8080" });
        return ok({});
      }
      if (path === "/zones/Z1/dns_records?name=media.example.com") return ok([]);
      if (path === "/zones/Z1/dns_records") { assert.equal(JSON.parse(init.body as string).content, "T1.cfargotunnel.com"); return ok({}); }
      if (path === "/accounts/A1/cfd_tunnel/T1/token") return ok("the-token");
      throw new Error("unexpected " + path);
    }) as unknown as typeof fetch;
    assert.deepEqual(await setupDomain(f, "tok_tok_tok_tok_tok_tok", "media.example.com", 8080), { token: "the-token", tunnelId: "T1" });
    assert.equal(calls.length, 7);
  });

  it("explains a missing zone and surfaces Cloudflare errors", async () => {
    const none = (async () => ({ ok: true, status: 200, json: async () => ({ success: true, result: [] }) })) as unknown as typeof fetch;
    await assert.rejects(setupDomain(none, "t", "media.example.com", 8080), /no zone for media.example.com/);
    const bad = (async () => ({ ok: false, status: 403, json: async () => ({ success: false, errors: [{ message: "Authentication error" }] }) })) as unknown as typeof fetch;
    await assert.rejects(setupDomain(bad, "t", "media.example.com", 8080), /Authentication error/);
  });
});
