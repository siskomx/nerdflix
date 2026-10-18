// Mounts a real WebDAV share through rclone + FUSE. Only runs where that exists: CI sets RCLONE_IT=1 and WEBDAV_URL after starting a
// disposable server (see .github/workflows/ci.yml, job "rclone"). Locally it is skipped.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./library.js";
import { Mounts, addRemote, initRemotes, parseRemote } from "./remotes.js";

describe("rclone mount (integration)", { skip: process.env.RCLONE_IT !== "1" }, () => {
  it("mounts a WebDAV share read-only and reads a file through it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hmp-it-"));
    const d = openDb(":memory:"); initRemotes(d);
    const p = parseRemote({ name: "dav", type: "webdav", url: process.env.WEBDAV_URL ?? "http://127.0.0.1:8089", user: "u", pass: "p", vendor: "other" });
    assert.equal(typeof p, "object");
    const r = addRemote(d, dataDir, p as Exclude<typeof p, string>);
    assert.equal(typeof r, "object");
    const m = new Mounts(d, dataDir, join(dataDir, "mnt"));
    try {
      await m.mount(r as Exclude<typeof r, string>);
      assert.equal(m.status((r as { id: number }).id).status, "online");
      const mp = m.mountPoint((r as { id: number }).id);
      assert.ok(readdirSync(mp).includes("hello.txt"));
      assert.equal(readFileSync(join(mp, "hello.txt"), "utf8").trim(), "hello from webdav");
    } finally { await m.unmount((r as { id: number }).id); }
  });
});
