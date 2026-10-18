import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "./library.js";
import { addSource, liveChannels, liveSources, parseSourceInput, parseUrl, replaceChannels } from "./live.js";

test("parseUrl: http(s) only, no embedded credentials, bare HDHomeRun host allowed", () => {
  assert.equal(parseUrl("192.168.1.50", "hdhomerun"), "http://192.168.1.50");
  assert.equal(parseUrl("http://h.example:8080/", "xtream"), "http://h.example:8080");
  for (const bad of ["", "ftp://x", "file:///etc/passwd", "http://u:p@h.example", "not a url", "h.example"]) assert.ok(!/^https?:/.test(parseUrl(bad, "m3u")), bad);
});

test("parseSourceInput validates type, name and xtream credentials", () => {
  assert.equal(typeof parseSourceInput({ type: "x", name: "a", url: "http://h" }), "string");
  assert.equal(typeof parseSourceInput({ type: "m3u", name: " ", url: "http://h" }), "string");
  assert.equal(typeof parseSourceInput({ type: "xtream", name: "a", url: "http://h", username: "u" }), "string");
  assert.deepEqual(parseSourceInput({ type: "m3u", name: "a", url: "http://h/list.m3u" }), { type: "m3u", name: "a", url: "http://h/list.m3u", username: null, password: null, epgUrl: null, content: null });
});

test("replaceChannels keeps hidden flags, drops duplicates; disabled sources hide their channels", () => {
  const db: DatabaseSync = openDb(":memory:");
  const s = addSource(db, { type: "m3u", name: "L", url: "http://h/l.m3u", username: null, password: null, epgUrl: null, content: null });
  assert.equal(replaceChannels(db, s.id, [{ ref: "a", name: "A" }, { ref: "b", name: "B" }, { ref: "b", name: "B again" }]), 2);
  db.prepare("UPDATE live_channels SET hidden = 1 WHERE ref = 'a'").run();
  replaceChannels(db, s.id, [{ ref: "a", name: "A2" }, { ref: "c", name: "C" }]);
  assert.deepEqual(liveChannels(db).map((c) => c.name), ["C"]);
  assert.equal(liveChannels(db, true).length, 2);
  db.prepare("UPDATE live_sources SET enabled = 0").run();
  assert.equal(liveChannels(db, true).length, 0);
  assert.equal(liveSources(db)[0].channels, 2);
});
