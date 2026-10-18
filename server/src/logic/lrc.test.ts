import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLrc } from "./lrc.js";

test("parseLrc: stamps, multi-stamp lines, offset, metadata dropped, sorted", () => {
  const r = parseLrc("[ar:Someone]\n[offset:500]\n[00:12.50]second\n[00:01.00][00:30.5]chorus\r\n[01:02]end");
  assert.equal(r.synced, true);
  assert.deepEqual(r.lines.map((l) => [l.t, l.text]), [[1.5, "chorus"], [13, "second"], [31, "chorus"], [62.5, "end"]]);
});

test("parseLrc: plain text becomes unsynced lines; empty stays empty", () => {
  assert.deepEqual(parseLrc("one\n\ntwo"), { synced: false, lines: [{ t: 0, text: "one" }, { t: 0, text: "two" }] });
  assert.deepEqual(parseLrc(""), { synced: false, lines: [] });
});
