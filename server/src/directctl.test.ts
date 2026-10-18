import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createDirectController } from "./directctl.js";
import { getSetting, openDb } from "./library.js";

const T = "cfut_" + "t".repeat(48);
const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, result }) });
// Cloudflare stub: the zone exists, every DNS call "works", the WAN-IP echoes fail (no network in tests).
const f = (async (url: string) => {
  if (!url.includes("api.cloudflare.com")) throw new Error("offline");
  if (url.includes("name=example.com")) return ok([{ id: "Z" }]);
  return ok([]);
}) as unknown as typeof fetch;

describe("direct access controller", () => {
  const make = (env: object = {}) => {
    const db = openDb(":memory:");
    // portmap off and a fake app: this test is about settings and state, not about opening sockets
    const c = createDirectController({ db, dataDir: mkdtempSync(join(tmpdir(), "hmp-dc-")), f, port: 0, publicPort: 443, getApp: () => ({ routing() {} }) as never, env: { portmap: false, ...env } });
    return { db, c };
  };

  it("is off until set, then saves the settings and reports the address; clear turns it off", async () => {
    const { db, c } = make();
    assert.equal(c.config(), null);
    await c.set("media.example.com", T);
    assert.deepEqual(c.config(), { hostname: "media.example.com", port: 443 });
    assert.equal((c.status() as any).address, "https://media.example.com");
    assert.equal(getSetting(db, "direct_hostname"), "media.example.com");
    c.clear(); c.stop();
    assert.equal(c.config(), null);
    assert.equal(getSetting(db, "direct_cf_token"), "");
  });

  it("rejects a bad hostname and a token that cannot see the domain, saving nothing", async () => {
    const { db, c } = make();
    await assert.rejects(c.set("nope", "tok"), /full hostname/);
    await assert.rejects(c.set("media.other.org", T), /no zone/);
    assert.ok(!getSetting(db, "direct_hostname"));
  });

  it("environment settings win and cannot be changed from Settings", async () => {
    const { c } = make({ hostname: "env.example.com", token: "t" });
    assert.equal(c.config()?.hostname, "env.example.com");
    await assert.rejects(c.set("media.example.com", T), /environment/);
    assert.throws(() => c.clear(), /environment/);
  });
});
