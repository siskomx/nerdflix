import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration, parseFeed } from "./rss.js";

test("parseDuration", () => {
  assert.equal(parseDuration("1:02:03"), 3723);
  assert.equal(parseDuration("12:30"), 750);
  assert.equal(parseDuration("90"), 90);
  assert.equal(parseDuration("soon"), null);
});

test("parseFeed reads show and episodes, skips items without an http enclosure", () => {
  const f = parseFeed(`<rss><channel><title>My &amp; Show</title><image><url>https://x.test/rss.jpg</url></image><itunes:image href="https://x.test/a.jpg"/>
    <item><title><![CDATA[Ep 1]]></title><guid>g1</guid><pubDate>Mon, 05 Oct 2026 10:00:00 GMT</pubDate><enclosure url="https://x.test/1.mp3" type="audio/mpeg"/><itunes:duration>10:00</itunes:duration><description>Before <b>bold</b> and <![CDATA[<em>after</em>]]>.</description></item>
    <item><title>No audio</title></item>
    <item><title>Bad</title><enclosure url="file:///etc/passwd"/></item></channel></rss>`);
  assert.ok(typeof f !== "string");
  assert.equal(f.title, "My & Show");
  assert.equal(f.image, "https://x.test/a.jpg");
  assert.equal(f.episodes.length, 1);
  assert.deepEqual([f.episodes[0].title, f.episodes[0].duration, f.episodes[0].desc], ["Ep 1", 600, "Before bold and after."]);
  assert.equal(parseFeed("<html></html>"), "not an RSS feed");
});
