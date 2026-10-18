import { test } from "node:test";
import assert from "node:assert/strict";
import { overbooked, recordArgs, recordingFile } from "./recordings.js";

test("overbooked: counts the busiest moment, back-to-back spans are fine", () => {
  const a = { start: 0, stop: 100 }, b = { start: 50, stop: 150 };
  assert.equal(overbooked([a], b, 2), false);
  assert.equal(overbooked([a], b, 1), true);
  assert.equal(overbooked([a], { start: 100, stop: 200 }, 1), false);
  assert.equal(overbooked([a, b], { start: 60, stop: 70 }, 2), true);
  assert.equal(overbooked([a, b], { start: 120, stop: 130 }, 2), false);
  assert.equal(overbooked([], a, 1), false);
});

test("recordingFile: strips path characters, dated in UTC", () => {
  assert.equal(recordingFile('News: 6/7 "Live"', Date.UTC(2026, 9, 13, 20, 5)), "News 6 7 Live 2026-10-13 2005.mkv");
  assert.match(recordingFile("///", 0), /^Recording 1970-01-01 0000\.mkv$/);
});

test("recordArgs: copy for the whole length, network-only whitelist for URLs", () => {
  const a = recordArgs("http://h/x.ts", 59.2, "o.mkv");
  assert.ok(a.includes("-protocol_whitelist") && a.join(" ").includes("-c copy -t 60 o.mkv"));
  assert.ok(!recordArgs("/tmp/in.ts", 5, "o.mkv").includes("-protocol_whitelist"));
});
