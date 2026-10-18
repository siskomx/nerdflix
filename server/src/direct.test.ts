import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectWanIp, isPublicIPv4, setA } from "./direct.js";

const text = (s: string) => ({ text: async () => s });
const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, result }) });

describe("direct access name updater", () => {
  it("only accepts public unicast IPv4", () => {
    for (const ip of ["8.8.8.8", "93.184.216.34", "100.63.0.1", "172.32.0.1"]) assert.ok(isPublicIPv4(ip), ip);
    for (const ip of ["10.0.0.1", "192.168.1.1", "172.16.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1", "224.0.0.1", "::1", "x", ""]) assert.ok(!isPublicIPv4(ip), ip);
  });

  it("needs two sources to agree and skips junk or failures", async () => {
    const answers: Record<string, string | Error> = { a: "<html>portal</html>", b: "1.2.3.4\n", c: "5.6.7.8", d: "1.2.3.4" };
    const f = (async (u: string) => { const v = answers[u]; if (v instanceof Error) throw v; return text(v); }) as unknown as typeof fetch;
    assert.equal(await detectWanIp(f, ["a", "b", "c", "d"]), "1.2.3.4");
    await assert.rejects(detectWanIp(f, ["a", "b", "c"]), /could not confirm/);
  });

  it("reads the ip= line of a Cloudflare trace and survives sources that resolve to 0.0.0.0", async () => {
    const trace = ["fl=1", "h=1.1.1.1", "ip=93.184.216.34", "ts=1"].join("\n");
    const f = (async (u: string) => text(u === "blocked" ? "0.0.0.0" : trace)) as unknown as typeof fetch;
    assert.equal(await detectWanIp(f, ["blocked", "blocked", "t1", "t2"]), "93.184.216.34");
  });

  it("creates, skips and updates the A record; refuses private addresses", async () => {
    let record: any = null; const writes: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.cloudflare.com/client/v4", "");
      if (path === "/zones?name=home.example.com") return ok([]);
      if (path === "/zones?name=example.com") return ok([{ id: "Z" }]);
      if (path.startsWith("/zones/Z/dns_records?")) return ok(record ? [record] : []);
      if (init.method === "POST" || init.method === "PUT") { writes.push(init.method); record = { id: "R", ...JSON.parse(init.body as string) }; return ok({}); }
      throw new Error("unexpected " + path);
    }) as unknown as typeof fetch;
    assert.equal(await setA(f, "t", "home.example.com", "1.2.3.4"), true);
    assert.equal(record.proxied, false);
    assert.equal(await setA(f, "t", "home.example.com", "1.2.3.4"), false);
    assert.equal(await setA(f, "t", "home.example.com", "1.2.3.5"), true);
    assert.deepEqual(writes, ["POST", "PUT"]);
    await assert.rejects(setA(f, "t", "home.example.com", "192.168.1.20"), /non-public/);
  });
});
