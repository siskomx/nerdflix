import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { discId, parseRelease, parseToc } from "./discid.js";

const Q = `Table of contents (audio tracks only):
track        length               begin        copy pre ch
===========================================================
  1.    16503 [03:40.03]        0 [00:00.00]    no   no  2
  2.    20000 [04:26.50]    16503 [03:40.03]    no   no  2
TOTAL   36503 [08:06.53]    (audio only)
`;

describe("disc id", () => {
  it("reads the table of contents with the 150-sector lead-in", () => {
    assert.deepEqual(parseToc(Q), { first: 1, last: 2, leadOut: 36653, offsets: [150, 16653] });
    assert.equal(parseToc("no disc"), null);
  });
  it("makes a 28-character MusicBrainz-safe id that depends on the layout", () => {
    const t = parseToc(Q)!, id = discId(t);
    assert.match(id, /^[A-Za-z0-9._-]{28}$/);
    assert.equal(discId(t), id);
    assert.notEqual(discId({ ...t, leadOut: t.leadOut + 1 }), id);
  });
  it("picks the medium carrying the disc from a lookup", () => {
    const json = { releases: [{ title: "Album", date: "1999-05-01", "artist-credit": [{ name: "Band", joinphrase: "" }],
      media: [{ discs: [{ id: "other" }], tracks: [] }, { discs: [{ id: "abc" }], tracks: [{ position: 1, title: "One" }, { position: 2, title: "Two", "artist-credit": [{ name: "Guest" }] }] }] }] };
    assert.deepEqual(parseRelease(json, "abc"), { album: "Album", artist: "Band", year: "1999", tracks: [{ n: 1, title: "One", artist: "Band" }, { n: 2, title: "Two", artist: "Guest" }] });
    assert.equal(parseRelease(json, "zzz"), null);
  });
});
