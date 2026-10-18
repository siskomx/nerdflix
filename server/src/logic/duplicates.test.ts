import test from "node:test";
import assert from "node:assert/strict";
import { findDuplicates, type Song } from "./duplicates.js";

const s = (id: number, title: string, artist: string, duration: number | null, size: number): Song => ({ id, title, artist, duration, size, path: `/m/${id}.mp3` });

test("same artist+title+length groups; highest bitrate is kept", () => {
  const g = findDuplicates([s(1, "Intro", "A", 100, 1_000_000), s(2, "intro", "a", 101, 4_000_000), s(3, "Other", "A", 100, 1)]);
  assert.equal(g.length, 1);
  assert.equal(g[0].keep.id, 2);
  assert.deepEqual(g[0].extras.map((x) => x.id), [1]);
});

test("different versions (length) and different artists are not duplicates", () => {
  assert.equal(findDuplicates([s(1, "Song", "A", 200, 1), s(2, "Song", "A", 260, 1)]).length, 0); // radio edit vs album
  assert.equal(findDuplicates([s(1, "Song", "A", 200, 1), s(2, "Song", "B", 200, 1)]).length, 0);
});

test("unknown duration is never grouped; tie keeps the lower id", () => {
  assert.equal(findDuplicates([s(1, "X", "A", null, 1), s(2, "X", "A", null, 1)]).length, 0);
  assert.equal(findDuplicates([s(5, "X", "A", 100, 10), s(4, "X", "A", 100, 10)])[0].keep.id, 4);
});
