import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore plain browser ES modules without types
import { zapModes, zapIndexes, channelByNumber, loadGuard } from "../../../web/zap.js";

const ids = [10, 11, 12, 13];
const key = (i: number) => "l" + ids[i];

test("zapping: all channels unless zapping favourites with at least two to go through", () => {
  assert.deepEqual(zapIndexes(ids, 10, key, new Set(), "all"), [0, 1, 2, 3]);
  assert.deepEqual(zapIndexes(ids, 10, key, undefined, "favs"), [0, 1, 2, 3]);
  assert.deepEqual(zapIndexes(ids, 10, key, new Set(["l12"]), "favs"), [0, 2]); // favourite + the one you are on
  assert.deepEqual(zapIndexes(ids, 12, key, new Set(["l12"]), "favs"), [0, 1, 2, 3]); // only the current one is a favourite: nowhere to zap
});

test("number pad: matches the channel number or the digits of a label like 2.1", () => {
  const list = [{ number: 2, label: "2.1" }, { number: 241 }, { number: 7, label: "7" }];
  assert.equal(channelByNumber(list, "241"), 1);
  assert.equal(channelByNumber(list, "021"), -1);
  assert.equal(channelByNumber(list, "21"), 0); // label "2.1" -> digits "21"
  assert.equal(channelByNumber(list, "007"), 2); // leading zeros are numbers too
  assert.equal(channelByNumber(list, "999"), -1);
  assert.equal(channelByNumber(list, ""), -1);
  assert.equal(channelByNumber(undefined, "2"), -1);
});

test("overlapping loads: only the newest is current and a stale one releases its session", () => {
  const S: Record<string, number> = {}, dropped: unknown[] = [];
  const a = loadGuard(S, (p: unknown) => dropped.push(p));
  assert.equal(a.current(), true);
  assert.equal(a.stale({ sid: "a" }), false);
  const b = loadGuard(S, (p: unknown) => dropped.push(p));
  assert.equal(a.current(), false);
  assert.equal(a.stale({ sid: "a" }), true);
  assert.deepEqual(dropped, [{ sid: "a" }]);
  assert.equal(b.stale({ sid: "b" }), false);
});

test("TV group selection, fallback and last channel", () => {
  const list = ids.map((id, i) => ({ id, group: ["News", "Sports", "Sports", "all"][i] }));
  assert.deepEqual(zapModes(list, new Set(["l10"])), ["all", "favs", "group:News", "group:Sports", "group:all"]);
  assert.deepEqual(zapIndexes(ids, 10, key, undefined, "group:Sports", list), [0, 1, 2]);
  assert.deepEqual(zapIndexes(ids, 10, key, undefined, "group:News", list), [0, 1, 2, 3]);
  assert.equal(channelByNumber(list, "0", 12), 2);
});
