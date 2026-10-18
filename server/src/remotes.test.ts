import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./library.js";
import { insideRoot } from "./libraries.js";
import { addRemote, deleteRemote, initRemotes, listRemotes, parseRemote, seal, unseal } from "./remotes.js";

describe("remote shares", () => {
  it("validates input and keeps only known fields", () => {
    assert.equal(parseRemote({ name: "", type: "smb", host: "h" }), "name required");
    assert.match(parseRemote({ name: "n", type: "nfs", host: "h" }) as string, /type must be/);
    assert.equal(parseRemote({ name: "n", type: "smb" }), "host required");
    assert.equal(parseRemote({ name: "n", type: "webdav", host: "h" }), "url required");
    assert.equal(parseRemote({ name: "n", type: "smb", host: "h", path: "../x" }), "bad path");
    const ok = parseRemote({ name: " NAS ", type: "smb", host: "10.0.0.2", user: "u", pass: "p", evil: "x", path: "/media" }) as Exclude<ReturnType<typeof parseRemote>, string>;
    assert.deepEqual(ok, { name: "NAS", type: "smb", path: "media", cfg: { host: "10.0.0.2", user: "u", pass: "p" } });
  });

  it("stores credentials encrypted, never in clear", () => {
    const dir = mkdtempSync(join(tmpdir(), "hmp-rem-"));
    const d = openDb(":memory:"); initRemotes(d);
    const p = parseRemote({ name: "NAS", type: "smb", host: "h", user: "u", pass: "hunter2-secret" }) as Exclude<ReturnType<typeof parseRemote>, string>;
    const r = addRemote(d, dir, p);
    assert.equal(typeof r, "object");
    const cfg = (d.prepare("SELECT cfg FROM remotes").get() as { cfg: string }).cfg;
    assert.ok(!cfg.includes("hunter2") && !Buffer.from(cfg, "base64").toString("latin1").includes("hunter2"));
    assert.deepEqual(unseal(dir, cfg), p.cfg);
    assert.deepEqual(Object.keys(listRemotes(d)[0]).sort(), ["id", "name", "path", "type"]);
    assert.equal(addRemote(d, dir, p), "a remote with that name exists");
    assert.ok(deleteRemote(d, (r as { id: number }).id));
    assert.equal(listRemotes(d).length, 0);
  });

  it("tampered ciphertext is rejected", () => {
    const dir = mkdtempSync(join(tmpdir(), "hmp-rem-"));
    const b = Buffer.from(seal(dir, { a: "b" }), "base64"); b[b.length - 1] ^= 1;
    assert.throws(() => unseal(dir, b.toString("base64")));
  });

  it("a library path may sit under any allowed root but not outside them", () => {
    const a = mkdtempSync(join(tmpdir(), "hmp-a-")), b = mkdtempSync(join(tmpdir(), "hmp-b-")); mkdirSync(join(b, "1"));
    assert.equal(insideRoot([a, b], join(b, "1")) !== undefined, true);
    assert.equal(insideRoot([a], join(b, "1")), undefined);
  });
});
