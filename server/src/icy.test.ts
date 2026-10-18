import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { icyTitle, parseIcy } from "./icy.js";

test("parseIcy", () => {
  assert.equal(parseIcy("StreamTitle='Artist - Song';StreamUrl='';\0\0"), "Artist - Song");
  assert.equal(parseIcy("StreamTitle='';"), null);
  assert.equal(parseIcy(""), null);
  assert.equal(parseIcy("StreamTitle='-';"), null);
  assert.equal(parseIcy("StreamTitle='BANDA ZARAPE - adw_ad:BANDA ZARAPE; durationMilliseconds:30000; artist:BANDA ZARAPE; title:EL CHANGO LLORON';"), "BANDA ZARAPE - EL CHANGO LLORON");
  assert.equal(parseIcy("StreamTitle='ESTUDIO RB (ESTUDIO RB)';"), "ESTUDIO RB");
});

test("icyTitle reads the first metadata block", async () => {
  const meta = Buffer.from("StreamTitle='Hello - World';");
  const block = Buffer.concat([Buffer.from([Math.ceil(meta.length / 16)]), meta, Buffer.alloc(Math.ceil(meta.length / 16) * 16 - meta.length)]);
  const srv = createServer((_req, res) => { res.writeHead(200, { "icy-metaint": "100" }); res.write(Buffer.concat([Buffer.alloc(100), block])); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try { assert.equal(await icyTitle(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/`), "Hello - World"); }
  finally { srv.closeAllConnections(); srv.close(); }
});

test("icyTitle is null without icy-metaint", async () => {
  const srv = createServer((_req, res) => { res.writeHead(200); res.end("x"); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try { assert.equal(await icyTitle(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/`), null); } finally { srv.close(); }
});
