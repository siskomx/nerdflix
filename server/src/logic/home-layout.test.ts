import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-ignore browser ES module
import { homeRows, featured } from "../../../web/home.js";

const layout = JSON.parse(readFileSync(new URL("../../../web/shared/home.json", import.meta.url), "utf8"));
const data = {
  continueWatching: [{ id: 1 }], recentlyAdded: [{ id: 1 }, { id: 2 }], movies: [{ id: 3 }],
  shows: [{ key: "series" }], because: [{ because: "Pilot", items: [{ id: 2 }] }], history: [{ id: 1 }],
};

test("home layout preserves TV order, deduplicates featured titles and respects local controls", () => {
  const collections = [{ id: 42, name: "Weekend", items: data.movies }];
  const rows = homeRows(layout, data, collections, ["resume"], {});
  assert.deepEqual(rows.map((r: any) => r.title), ["Continue", "Because you watched Pilot", "Recently added", "Movies", "Shows", "Weekend", "History"]);
  assert.equal(rows[5].seeAll, "#/collection/42");
  assert.deepEqual(featured(layout, data), [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.deepEqual(homeRows(layout, data, [], [], { recent: false, movies: false, history: false }).map((r: any) => r.title), ["Shows"]);
  assert.deepEqual(homeRows(layout, {}, [], [], {}), []);
});

test("unavailable optional rows leave valid titles visible", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../test-fixtures/home-partial.json", import.meta.url), "utf8"));
  const rows = homeRows(layout, fixture.data, null, [], {});
  assert.deepEqual(rows.map((row: { title: string }) => row.title), fixture.titles);
  assert.deepEqual(rows[0].items.map((item: { id: number }) => item.id), fixture.featured);
  assert.deepEqual(featured(layout, fixture.data).map((item: { id: number }) => item.id), fixture.featured);
});
