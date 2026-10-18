import { test } from "node:test";
import assert from "node:assert/strict";
import { planTrickplay, trickplayArgs } from "./trickplay.js";

test("planTrickplay: 10 s steps for a film, stretched for very long files, none for clips", () => {
  const f = planTrickplay(7200, 1920, 1080)!;
  assert.deepEqual([f.interval, f.count, f.cols, f.rows, f.w, f.h], [12, 600, 10, 60, 160, 90]);
  const short = planTrickplay(95, 1280, 720)!;
  assert.deepEqual([short.interval, short.count, short.rows], [10, 9, 1]);
  assert.equal(planTrickplay(10, 1280, 720), undefined);
  assert.equal(planTrickplay(600, 0, 720), undefined);
});

test("planTrickplay: thumbnail height is even for odd aspect ratios", () => {
  assert.equal(planTrickplay(600, 1000, 563)!.h % 2, 0);
});

test("trickplayArgs: one frame out, tile matches the plan", () => {
  const a = trickplayArgs("in.mkv", planTrickplay(95, 1280, 720)!, "out.jpg");
  assert.ok(a.includes("fps=1/10,scale=160:-2,tile=10x1"));
  assert.equal(a.at(-1), "out.jpg");
  assert.equal(a[a.indexOf("-skip_frame") + 1], "nokey"); // before -i: decode keyframes only
  assert.ok(a.indexOf("-skip_frame") < a.indexOf("-i"));
});
