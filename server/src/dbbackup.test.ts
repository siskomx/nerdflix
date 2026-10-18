import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { backupDb, space } from "./dbbackup.js";

test("backup writes a readable copy and keeps only the newest N", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (42)");
  const dir = mkdtempSync(join(tmpdir(), "hmp-bk-"));
  for (let d = 1; d <= 5; d++) backupDb(db, dir, 3, new Date(`2026-01-0${d}T00:00:00Z`));
  assert.deepEqual(readdirSync(dir).sort(), ["library-2026-01-03.db", "library-2026-01-04.db", "library-2026-01-05.db"]);
  backupDb(db, dir, 3, new Date("2026-01-05T12:00:00Z")); // same day twice: overwritten, not an error
  const copy = new DatabaseSync(join(dir, "library-2026-01-05.db"));
  assert.equal((copy.prepare("SELECT x FROM t").get() as { x: number }).x, 42);
});

test("space reports a used percentage for an existing path and null for a missing one", () => {
  const s = space(tmpdir());
  assert.ok(s && s.usedPct >= 0 && s.usedPct <= 100 && s.totalGb > 0);
  assert.equal(space(join(tmpdir(), "no-such-dir-hmp")), null);
});
