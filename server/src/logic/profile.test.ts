import test from "node:test";
import assert from "node:assert/strict";
import { allowedRatings, OPEN, parseProfile, visibleSql } from "./profile.js";

test("rating cap: movie and TV ladders share one cap, unknown caps allow nothing", () => {
  assert.deepEqual(allowedRatings("PG"), ["TV-Y", "G", "TV-G", "TV-Y7", "PG", "TV-PG"]);
  assert.ok(allowedRatings("PG-13").includes("TV-14") && !allowedRatings("PG-13").includes("R"));
  assert.deepEqual(allowedRatings("XYZ"), []);
});

test("visibleSql: open profile adds nothing; caps and types add clauses; music is exempt from ratings", () => {
  assert.equal(visibleSql(OPEN), "");
  const sql = visibleSql({ kids: true, maxRating: "G", types: ["movies", "music"] });
  assert.match(sql, /m\.season IS NULL/);
  assert.match(sql, /m\.kind = 'audio' OR m\.certification IN \('TV-Y','G','TV-G'\)/);
  assert.doesNotMatch(sql, /m\.kind <> 'audio'/);
});

test("parseProfile validates", () => {
  assert.deepEqual(parseProfile({ name: " Kid ", kids: true, maxRating: "PG", types: ["movies"] }), { name: "Kid", kids: true, maxRating: "PG", types: ["movies"] });
  for (const bad of [null, { name: "" }, { kids: "y" }, { maxRating: "X" }, { types: ["games"] }]) assert.equal(typeof parseProfile(bad), "string");
});

test("parseProfile: avatar must be a known picture or null", () => {
  assert.deepEqual(parseProfile({ avatar: "jaguar" }), { avatar: "jaguar" });
  assert.deepEqual(parseProfile({ avatar: null }), { avatar: null });
  assert.equal(parseProfile({ avatar: "<script>" }), "bad avatar");
});
