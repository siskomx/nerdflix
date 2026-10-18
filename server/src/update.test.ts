import { test } from "node:test";
import assert from "node:assert/strict";
import { checkUpdate, latestTag, newer } from "./update.js";

test("version compare and latest tag", () => {
  assert.ok(newer("0.10.0", "0.9.9"));
  assert.ok(!newer("0.1.1", "0.1.1"));
  assert.equal(latestTag(["latest", "0.1.0", "0.1.10", "0.1.2"]), "0.1.10");
});

test("checkUpdate flags a newer tag, never on dev builds", async () => {
  const f = (async (u: string) => ({ ok: true, status: 200, json: async () => (String(u).includes("/token") ? { token: "t" } : { tags: ["0.1.1", "0.2.0"] }) })) as unknown as typeof fetch;
  assert.equal((await checkUpdate("0.1.1", "k", f)).available, true);
  assert.equal((await checkUpdate("dev", "k", f)).available, false);
  assert.match((await checkUpdate("0.1.1", "k", (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).error, /offline/);
});
