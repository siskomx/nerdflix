import { test } from "node:test";
import assert from "node:assert/strict";
import { downloadArgs } from "./download.js";

test("downloadArgs: 720p cap, mp4 faststart, first audio only, output last", () => {
  const a = downloadArgs("in.mkv", null, "out.mp4");
  assert.ok(a.join(" ").includes("scale=-2:'min(720,ih)'"));
  assert.ok(a.includes("+faststart") && a.includes("0:a:0?"));
  assert.equal(a.at(-1), "out.mp4");
});
