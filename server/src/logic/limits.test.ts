import { test } from "node:test";
import assert from "node:assert/strict";
import { NowPlaying, capHeight, parseLimits, withinHours } from "./limits.js";

test("parseLimits: accepts ranges and null, rejects junk", () => {
  assert.deepEqual(parseLimits({ maxStreams: 2, maxHeight: null }), { maxStreams: 2, maxHeight: null });
  for (const bad of [{ maxStreams: 0 }, { maxHeight: 100 }, { hoursFrom: 24 }, { maxStreams: "2" }, { hoursTo: 1.5 }]) assert.equal(typeof parseLimits(bad), "string");
});

test("withinHours: plain window, wrap past midnight, open when unset", () => {
  const at = (h: number) => new Date(2026, 0, 1, h, 30);
  assert.equal(withinHours({ hoursFrom: 7, hoursTo: 21 }, at(7)), true);
  assert.equal(withinHours({ hoursFrom: 7, hoursTo: 21 }, at(21)), false);
  assert.equal(withinHours({ hoursFrom: 22, hoursTo: 6 }, at(23)), true);
  assert.equal(withinHours({ hoursFrom: 22, hoursTo: 6 }, at(12)), false);
  assert.equal(withinHours({ hoursFrom: null, hoursTo: 6 }, at(12)), true);
});

test("capHeight: the lower of limit and request", () => {
  assert.equal(capHeight(720, 1080), 720);
  assert.equal(capHeight(720, undefined), 720);
  assert.equal(capHeight(720, 480), 480);
  assert.equal(capHeight(null, 1080), 1080);
  assert.equal(capHeight(null, undefined), undefined);
});

test("NowPlaying: counts other clients of a profile, expires silent ones, keeps start time on the same item", () => {
  const n = new NowPlaying(1000);
  n.start("a", 2, 10, "x", 0); n.start("b", 2, 11, "y", 0); n.start("c", 3, 12, "z", 0);
  assert.equal(n.others(2, "a", 500), 1);
  n.beat("b", 11, 900); n.start("a", 2, 10, "x", 900);
  assert.equal(n.active(1500).find((p) => p.key === "a")!.since, 0);
  assert.equal(n.others(2, "a", 1900), 1); // b beat at 900, still alive; c is another profile
  assert.equal(n.others(2, "a", 2500), 0); // b went quiet
  n.stop("a");
  assert.equal(n.active(2500).some((p) => p.key === "a"), false);
});
