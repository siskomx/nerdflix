import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTitle } from "./title.js";
import { parseName } from "./filename.js";
import { jaroWinkler, tokenSetRatio, titleSimilarity } from "./fuzzy.js";
import { getUpNext, resolveSkip } from "./upnext.js";

test("normalizeTitle", () => {
  assert.equal(normalizeTitle("The Matrix"), "matrix");
  assert.equal(normalizeTitle("Amélie"), "amelie");
  assert.equal(normalizeTitle("Rocky II"), "rocky 2");
  assert.equal(normalizeTitle("Tom & Jerry: The Movie!"), "tom and jerry the movie");
  assert.equal(normalizeTitle("I Robot"), "i robot"); // "I" not a numeral
  assert.equal(normalizeTitle("The"), "the"); // lone article kept
});

test("parseName", () => {
  assert.deepEqual(parseName("The.Matrix.1999.1080p.BluRay.x264-GRP"), { title: "The Matrix", year: 1999 });
  assert.deepEqual(parseName("Some Show S02E05 720p WEB-DL"), { title: "Some Show", season: 2, episode: 5 });
  assert.deepEqual(parseName("Show_Name_1x07"), { title: "Show Name", season: 1, episode: 7 });
  assert.deepEqual(parseName("Blade Runner (1982)"), { title: "Blade Runner", year: 1982 });
  assert.deepEqual(parseName("2012"), { title: "2012" }); // year-only name stays a title
  assert.deepEqual(parseName("Plain Song"), { title: "Plain Song" });
});

test("fuzzy", () => {
  assert.equal(jaroWinkler("abc", "abc"), 1);
  assert.ok(jaroWinkler("martha", "marhta") > 0.96); // classic reference ~0.961
  assert.ok(jaroWinkler("abc", "xyz") === 0);
  assert.equal(tokenSetRatio("a b c", "c b a"), 1);
  assert.ok(titleSimilarity("star wars", "star wars episode 4") > 0.5);
});

test("getUpNext", () => {
  const eps = [
    { id: 3, season: 2, episode: 1 },
    { id: 1, season: 1, episode: 1 },
    { id: 2, season: 1, episode: 2 },
  ];
  assert.equal(getUpNext(eps, 1)?.id, 2);
  assert.equal(getUpNext(eps, 2)?.id, 3); // crosses season
  assert.equal(getUpNext(eps, 3), undefined);
  assert.equal(getUpNext(eps, 99), undefined);
});

test("resolveSkip", () => {
  const ms = [{ kind: "intro" as const, start: 10, end: 90 }, { kind: "credits" as const, start: 3000, end: 4000 }];
  assert.deepEqual(resolveSkip(ms, 10, 3600), { kind: "intro", to: 90 });
  assert.equal(resolveSkip(ms, 90, 3600), undefined); // end exclusive
  assert.deepEqual(resolveSkip(ms, 3100, 3600), { kind: "credits", to: 3600 }); // clamped
  assert.equal(resolveSkip(ms, 500, 3600), undefined);
});
