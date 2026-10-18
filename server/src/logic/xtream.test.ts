import test from "node:test";
import assert from "node:assert/strict";
import { parseAccount, parseXtreamChannels, xtreamStreamUrl } from "./xtream.js";

test("parseAccount: auth flag, status, connection limit", () => {
  assert.deepEqual(parseAccount({ user_info: { auth: 1, status: "Active", max_connections: "3" } }), { maxConnections: 3 });
  assert.equal(typeof parseAccount({ user_info: { auth: 0 } }), "string");
  assert.equal(typeof parseAccount({ user_info: { auth: 1, status: "Expired" } }), "string");
  assert.equal(typeof parseAccount({}), "string");
});

test("parseXtreamChannels maps categories, drops bad ids, ignores non-http logos", () => {
  const out = parseXtreamChannels(
    [{ stream_id: 101, num: 1, name: "News", category_id: "5", stream_icon: "http://x/l.png", epg_channel_id: "news.us" }, { stream_id: "../x", name: "Bad" }, { stream_id: 7, name: " ", }, { stream_id: 8, name: "Odd", stream_icon: "javascript:1" }],
    [{ category_id: "5", category_name: "US News" }]);
  assert.deepEqual(out, [{ ref: "101", name: "News", number: 1, group: "US News", logo: "http://x/l.png", epgId: "news.us" }, { ref: "8", name: "Odd", number: undefined, group: undefined, logo: undefined, epgId: undefined }]);
});

test("stream url encodes credentials and refuses odd ids", () => {
  assert.equal(xtreamStreamUrl("http://h:80", "a b", "p/w", "12"), "http://h:80/live/a%20b/p%2Fw/12.ts");
  assert.equal(xtreamStreamUrl("http://h", "u", "p", "1/../2"), undefined);
});
