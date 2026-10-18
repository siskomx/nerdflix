import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { discoverRequest, hdhrStreamUrl, parseDiscover, parseDiscoverReply, parseLineup } from "./hdhr.js";

test("parseLineup keeps valid non-DRM channels and rejects odd guide numbers", () => {
  const l = parseLineup([{ GuideNumber: "7.1", GuideName: "ABC", HD: 1 }, { GuideNumber: "8", GuideName: "X", DRM: 1 }, { GuideNumber: "../1", GuideName: "Y" }, { GuideNumber: "12", GuideName: "" }, null]);
  assert.deepEqual(l.map((c) => [c.ref, c.number, c.name, c.hd]), [["7.1", 7, "ABC", true], ["12", 12, "Channel 12", false]]);
  assert.deepEqual(parseLineup({}), []);
});

test("parseDiscover / stream url use only the configured host", () => {
  assert.equal(typeof parseDiscover({}, "http://h"), "string");
  assert.equal((parseDiscover({ FriendlyName: "A", TunerCount: 4 }, "http://h") as { tuners: number }).tuners, 4);
  assert.equal(hdhrStreamUrl("http://192.168.1.50:80", "7.1"), "http://192.168.1.50:5004/auto/v7.1");
  assert.equal(hdhrStreamUrl("http://192.168.1.50", "7.1/../../x"), undefined);
});

test("discovery packet: valid CRC; reply parsing reads the base url and rejects corruption", () => {
  const req = discoverRequest();
  assert.equal(req.readUInt32LE(req.length - 4), crc32(req.subarray(0, req.length - 4)));
  const url = Buffer.from("http://192.168.1.50:80");
  const payload = Buffer.concat([Buffer.from([0x01, 4, 0, 0, 0, 1, 0x2a, url.length]), url]);
  const head = Buffer.alloc(4); head.writeUInt16BE(3, 0); head.writeUInt16BE(payload.length, 2);
  const body = Buffer.concat([head, payload]); const crc = Buffer.alloc(4); crc.writeUInt32LE(crc32(body));
  const reply = Buffer.concat([body, crc]);
  assert.equal(parseDiscoverReply(reply), "http://192.168.1.50:80");
  reply[8] ^= 1;
  assert.equal(parseDiscoverReply(reply), undefined);
  assert.equal(parseDiscoverReply(Buffer.from("junk")), undefined);
});
