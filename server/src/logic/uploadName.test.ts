import { test } from "node:test";
import assert from "node:assert/strict";
import { uploadName } from "./uploadName.js";

test("uploadName keeps the base name and rejects tricks", () => {
  assert.equal(uploadName("Movie (2020).mkv"), "Movie (2020).mkv");
  assert.equal(uploadName("..\..\etc/passwd"), "passwd");
  assert.equal(uploadName("a:b?.mp3"), "a_b_.mp3");
  for (const bad of ["", ".hidden", "x.part", "..", undefined]) assert.equal(uploadName(bad), null);
});
