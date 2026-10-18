import { test } from "node:test";
import assert from "node:assert/strict";
import { guardedGet } from "./podcasts.js";

test("guardedGet refuses private addresses, including IP literals", async () => {
  for (const u of ["http://127.0.0.1:1/", "http://[::1]/", "http://192.168.1.5/", "http://localhost/"]) await assert.rejects(guardedGet(u), /not allowed/);
});
