import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { openDb } from "./library.js";
import { NowPlaying } from "./logic/limits.js";
import { addWebhook, deleteWebhook, emit, initWebhooks, listWebhooks, watchStops } from "./webhooks.js";

describe("webhooks", () => {
  it("accepts public http(s) urls only and known events", () => {
    const d = openDb(":memory:"); initWebhooks(d);
    for (const bad of ["not a url", "ftp://example.com/x", "http://localhost/x", "http://192.168.1.5/x", "http://169.254.169.254/latest", "http://[::1]/x"])
      assert.equal(typeof addWebhook(d, bad, undefined), "string", bad);
    assert.equal(typeof addWebhook(d, "https://example.com/h", ["nope"]), "string");
    assert.equal(typeof addWebhook(d, "https://example.com/h", []), "string");
    const ok = addWebhook(d, "https://example.com/h", ["item.added"]);
    assert.ok(typeof ok !== "string" && ok.secret.length === 48);
    assert.deepEqual(listWebhooks(d).map((w) => [w.url, w.events]), [["https://example.com/h", "item.added"]]);
    assert.equal(deleteWebhook(d, (ok as { id: number }).id), true);
  });

  it("posts a signed body only to hooks that subscribed, and records the outcome", async () => {
    const d = openDb(":memory:"); initWebhooks(d);
    const a = addWebhook(d, "https://a.example.com/h", ["playback.start"]) as { secret: string };
    addWebhook(d, "https://b.example.com/h", ["item.added"]);
    addWebhook(d, "https://c.example.com/h", ["playback.start"]);
    const seen: { url: string; body: string; headers: Record<string, string> }[] = [];
    await emit(d, "playback.start", { title: "X" }, async (url, body, headers) => { seen.push({ url, body, headers }); if (url.includes("c.example")) throw new Error("boom"); return 204; }, 0);
    assert.deepEqual(seen.map((s) => s.url), ["https://a.example.com/h", "https://c.example.com/h"]);
    assert.deepEqual(JSON.parse(seen[0].body), { event: "playback.start", time: "1970-01-01T00:00:00.000Z", data: { title: "X" } });
    assert.equal(seen[0].headers["x-hmp-signature"], createHmac("sha256", a.secret).update(seen[0].body).digest("hex"));
    assert.deepEqual(listWebhooks(d).map((w) => w.last_status), ["204", null, "boom"]);
  });

  it("notices a player that stopped reporting", () => {
    const np = new NowPlaying(1000), stopped: number[] = [];
    const w = watchStops(np, (p) => stopped.push(p.mediaId), 3_600_000);
    const t = Date.now();
    np.start("admin", 1, 7, "Seven", t);
    w.tick();
    np.start("admin", 1, 8, "Eight", t + 10); // switching items stops the old one
    w.tick();
    assert.deepEqual(stopped, [7]);
    np.beat("admin", 8, t + 100);
    w.tick();
    assert.deepEqual(stopped, [7]);
    w.close();
  });
});
