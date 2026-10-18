import test from "node:test";
import assert from "node:assert/strict";
import { XmltvParser, parseXmltvTime, unescapeXml } from "./xmltv.js";

const xml = `<?xml version="1.0"?><tv><channel id="a.1"><display-name>A</display-name></channel>
<programme start="20240131183000 +0100" stop="20240131190000 +0100" channel="a.1"><title lang="en">News &amp; Weather</title><desc><![CDATA[Top <stories>]]></desc></programme>
<programme start="20240131190000 +0000" stop="20240131180000 +0000" channel="a.1"><title>Backwards</title></programme>
<programme start="20240131190000 +0000" stop="20240131200000 +0000" channel="b"><title>Late</title></programme></tv>`;

test("parseXmltvTime honours the offset", () => {
  assert.equal(parseXmltvTime("20240131183000 +0100"), Date.UTC(2024, 0, 31, 17, 30));
  assert.equal(parseXmltvTime("202401311830 -0500"), Date.UTC(2024, 0, 31, 23, 30));
  assert.equal(parseXmltvTime("garbage"), undefined);
});

test("unescapeXml handles entities, numeric refs and CDATA, leaves unknown ones", () => {
  assert.equal(unescapeXml("a &amp; b &#65; &#x42; &nope; <![CDATA[<x>]]>"), "a & b A B &nope; <x>");
});

test("parser returns complete programmes even when chunks split them anywhere", () => {
  for (const size of [7, 50, 1000]) {
    const p = new XmltvParser(), got = [];
    for (let i = 0; i < xml.length; i += size) got.push(...p.push(xml.slice(i, i + size)));
    assert.deepEqual(got.map((g) => [g.channel, g.title, g.desc]), [["a.1", "News & Weather", "Top <stories>"], ["b", "Late", ""]], `chunk ${size}`); // the backwards one is dropped
  }
});
