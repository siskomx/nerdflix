import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSearch } from "./youtube.js";

test("parseSearch pulls videos out of nested renderers, once each", () => {
  const v = (id: string) => ({ videoRenderer: { videoId: id, title: { runs: [{ text: "Song " }, { text: id }] }, ownerText: { runs: [{ text: "Chan" }] }, lengthText: { simpleText: "3:21" }, thumbnail: { thumbnails: [{ url: "a" }, { url: "b" }] } } });
  const r = parseSearch({ contents: [{ items: [v("aaaaaaaaaaa"), v("bbbbbbbbbbb"), v("aaaaaaaaaaa")] }, { channelRenderer: { channelId: "x" } }] });
  assert.deepEqual(r.map((x) => x.id), ["aaaaaaaaaaa", "bbbbbbbbbbb"]);
  assert.equal(r[0].title, "Song aaaaaaaaaaa"); assert.equal(r[0].thumb, "b"); assert.equal(r[0].duration, "3:21");
  assert.deepEqual(parseSearch(null), []);
});
