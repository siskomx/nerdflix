import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mp4Truncated } from "./truncated.js";

const box = (type: string, body: number, declared = body + 8) => { const b = Buffer.alloc(8 + body); b.writeUInt32BE(declared, 0); b.write(type, 4); return b; };

test("mp4Truncated: a box that runs past the end of the file is a partial copy", () => {
  const d = mkdtempSync(join(tmpdir(), "hmp-trunc-")), f = (n: string, ...p: Buffer[]) => { writeFileSync(join(d, n), Buffer.concat(p)); return join(d, n); };
  assert.equal(mp4Truncated(f("ok.mp4", box("ftyp", 8), box("moov", 20), box("mdat", 100))), false);
  assert.equal(mp4Truncated(f("cut.mp4", box("ftyp", 8), box("moov", 20), box("mdat", 100, 5000))), true); // mdat claims 5000 bytes, 108 are there
  assert.equal(mp4Truncated(f("rest.mp4", box("ftyp", 8), box("mdat", 10, 0))), false); // size 0 = to end of file
});
