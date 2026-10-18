import test from "node:test";
import assert from "node:assert/strict";
import { guide, whatIsOn, type Channel } from "./channel.js";

const ch: Channel = { id: "c1", epoch: 0, items: [10, 20, 30, 40, 50].map((d, i) => ({ id: i + 1, duration: d })) }; // 150 s cycle

test("whatIsOn: deterministic, offset and next are consistent, boundaries belong to the new item", () => {
  const a = whatIsOn(ch, 12_345)!, b = whatIsOn(ch, 12_345)!;
  assert.deepEqual(a, b);
  assert.ok(a.start <= 12_345 && 12_345 < a.end);
  assert.equal(a.offset, (12_345 - a.start) / 1000);
  assert.equal(a.next.start, a.end);
  assert.equal(whatIsOn(ch, a.end)!.item.id, a.next.item.id); // next is what actually follows
  assert.equal(whatIsOn(ch, a.end)!.offset, 0);
});

test("each cycle plays every item exactly once, in a different order across cycles", () => {
  const ids = (c: number) => guide(ch, c * 150_000, c * 150_000 + 149_999).map((s) => s.item.id);
  for (const c of [0, 1, 7]) assert.deepEqual([...ids(c)].sort(), [1, 2, 3, 4, 5]);
  assert.notDeepEqual(ids(0), ids(1));
});

test("no item plays twice in a row across the cycle seam (3+ items)", () => {
  const ids = guide(ch, 0, 150_000 * 300).map((s) => s.item.id);
  for (let i = 1; i < ids.length; i++) assert.notEqual(ids[i], ids[i - 1]);
});

test("different channels get different orders; empty or pre-epoch gives nothing", () => {
  const other = { ...ch, id: "c2" };
  assert.notDeepEqual(guide(ch, 0, 149_999).map((s) => s.item.id), guide(other, 0, 149_999).map((s) => s.item.id));
  assert.equal(whatIsOn({ ...ch, items: [] }, 5), undefined);
  assert.equal(whatIsOn({ ...ch, epoch: 1000 }, 5), undefined);
  assert.equal(whatIsOn({ ...ch, items: [{ id: 1, duration: 0 }] }, 5), undefined);
});

test("guide covers the window without gaps", () => {
  const g = guide(ch, 40_000, 400_000);
  assert.ok(g[0].start <= 40_000 && g.at(-1)!.end >= 400_000);
  for (let i = 1; i < g.length; i++) assert.equal(g[i].start, g[i - 1].end);
});
