import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The web UI has no build step, so a stray character only shows up as a blank page. Parse every module.
test("web modules parse", () => {
  const web = join(import.meta.dirname, "..", "..", "web"), tmp = mkdtempSync(join(tmpdir(), "hmp-web-"));
  for (const f of readdirSync(web).filter((n) => n.endsWith(".js"))) {
    copyFileSync(join(web, f), join(tmp, f.replace(/\.js$/, ".mjs")));
    assert.doesNotThrow(() => execFileSync(process.execPath, ["--check", join(tmp, f.replace(/\.js$/, ".mjs"))], { stdio: "pipe" }), f);
  }
});
