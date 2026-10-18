import test from "node:test";
import assert from "node:assert/strict";
import { parseM3u } from "./m3u.js";
import { isPrivateHost, streamAllowed } from "./ssrf.js";

const list = `\uFEFF#EXTM3U x-tvg-url="http://g.example/epg.xml.gz,http://other"
#EXTINF:-1 tvg-id="news.us" tvg-logo="http://l/x.png" tvg-chno="5" group-title="News, US",News One
http://s.example/live/1.ts
#EXTINF:-1 group-title="Local",Evil
file:///etc/passwd
#EXTINF:-1,Plain
#EXTGRP:Misc
https://s.example/2.m3u8
#EXTINF:-1,Plain
https://s.example/2.m3u8
#EXTINF:-1,
http://s.example/noname
`;

test("parseM3u: attributes, commas in group, guide url, drops non-http, dedupes, stable refs", () => {
  const r = parseM3u(list), r2 = parseM3u(list);
  assert.equal(r.epgUrl, "http://g.example/epg.xml.gz");
  assert.deepEqual(r.channels.map((c) => [c.name, c.group, c.number, c.epgId, c.logo]), [["News One", "News, US", 5, "news.us", "http://l/x.png"], ["Plain", "Misc", undefined, undefined, undefined]]);
  assert.deepEqual(r.channels.map((c) => c.ref), r2.channels.map((c) => c.ref));
  assert.equal(parseM3u("not a playlist").channels.length, 0);
});

test("ssrf: private/loopback/metadata hosts refused unless they are the configured source host", () => {
  for (const h of ["127.0.0.1", "localhost", "10.1.2.3", "192.168.1.1", "172.20.0.1", "169.254.169.254", "[::1]", "fd00::1", "nas.local", "100.100.1.1"]) assert.ok(isPrivateHost(h), h);
  for (const h of ["8.8.8.8", "cdn.example.com", "172.32.0.1"]) assert.ok(!isPrivateHost(h), h);
  assert.ok(streamAllowed("http://cdn.example/l.m3u", "http://other.example/1.ts"));
  assert.ok(!streamAllowed("http://cdn.example/l.m3u", "http://127.0.0.1:8080/admin"));
  assert.ok(!streamAllowed("http://cdn.example/l.m3u", "file:///etc/passwd"));
  assert.ok(streamAllowed("http://192.168.1.9/l.m3u", "http://192.168.1.9:8000/1.ts")); // LAN IPTV box serves its own streams
  assert.ok(!streamAllowed("http://192.168.1.9/l.m3u", "http://192.168.1.10/1.ts"));
});
