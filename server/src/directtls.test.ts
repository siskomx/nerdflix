import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildApp } from "./app.js";
import { openDb } from "./library.js";
import { HlsManager } from "./hls.js";

describe("direct listener rules", () => {
  let base = "", directBase = "";
  const closers: (() => void)[] = [];
  before(async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hmp-direct-"));
    mkdirSync(join(tmp, "web"));
    const { app } = await buildApp({ db: openDb(":memory:"), mediaRoot: tmp, webDir: join(tmp, "web"), dataDir: join(tmp, "data"), adminToken: "ADMIN", hls: new HlsManager({ baseDir: join(tmp, "hls"), encoder: "libx264" }), directCtl: { config: () => ({ hostname: "media.example.com", port: 443 }), status: () => ({ enabled: true }), set: async () => {}, clear: () => {} } });
    await app.ready();
    // Same wiring as startDirectListener, minus TLS: sockets marked `direct` and requests handed to the app.
    const plain = createServer((req, res) => app.routing(req, res));
    const direct = createServer((req, res) => { (req.socket as { direct?: boolean }).direct = true; app.routing(req, res); });
    for (const s of [plain, direct]) { await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); closers.push(() => s.close()); }
    base = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
    directBase = `http://127.0.0.1:${(direct.address() as AddressInfo).port}`;
  });
  after(() => closers.forEach((c) => c()));

  it("refuses the root admin token only on the direct listener", async () => {
    const h = { authorization: "Bearer ADMIN" };
    assert.equal((await fetch(base + "/api/endpoints", { headers: h })).status, 200);
    assert.equal((await fetch(directBase + "/api/endpoints", { headers: h })).status, 403);
    assert.equal((await fetch(directBase + "/api/endpoints")).status, 401);
    assert.equal((await fetch(directBase + "/api/health")).status, 200);
  });

  it("advertises the direct address", async () => {
    assert.deepEqual(await (await fetch(base + "/api/endpoints", { headers: { authorization: "Bearer ADMIN" } })).json().then((j: any) => j.direct), "https://media.example.com");
  });
});
