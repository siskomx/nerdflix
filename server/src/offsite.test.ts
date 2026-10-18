import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyOffsite, heartbeat } from "./offsite.js";

describe("offsite backup + heartbeat", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hmp-off-"));
  const file = join(tmp, "library-2026-01-09.db");
  writeFileSync(file, "db");

  it("copies to a folder and keeps the newest N", async () => {
    const dir = join(tmp, "out");
    for (const d of ["01", "02", "03"]) await copyOffsite(join(tmp, `library-2026-01-${d}.db`).replace(/.*/, (p) => { writeFileSync(p, "x"); return p; }), { dir, keep: 2 });
    assert.deepEqual(readdirSync(dir).sort(), ["library-2026-01-02.db", "library-2026-01-03.db"]);
  });

  it("PUTs with basic auth moved out of the URL; fails loudly on HTTP errors", async () => {
    let seen: { url: string; auth?: string; method?: string } | undefined;
    const f = (async (u: URL, i: RequestInit) => { seen = { url: String(u), auth: (i.headers as Record<string, string>).authorization, method: i.method }; return new Response("", { status: 201 }); }) as unknown as typeof fetch;
    assert.deepEqual(await copyOffsite(file, { putUrl: "https://me:p%40ss@dav.example/backups" }, f), ["put"]);
    assert.equal(seen!.url, "https://dav.example/backups/library-2026-01-09.db");
    assert.equal(seen!.auth, "Basic " + Buffer.from("me:p@ss").toString("base64"));
    await assert.rejects(copyOffsite(file, { putUrl: "https://dav.example/x" }, (async () => new Response("", { status: 403 })) as unknown as typeof fetch), /HTTP 403/);
  });

  it("heartbeat pings only when healthy", async () => {
    let hits = 0;
    const f = (async () => { hits++; return new Response("ok"); }) as unknown as typeof fetch;
    assert.equal(await heartbeat("https://hc/x", () => true, f), true);
    assert.equal(await heartbeat("https://hc/x", () => false, f), false);
    assert.equal(hits, 1);
  });
});
