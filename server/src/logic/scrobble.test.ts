import test from "node:test";
import assert from "node:assert/strict";
import { listenBrainzBody, shouldScrobble, validToken } from "./scrobble.js";

test("scrobble rule: half or four minutes, never under 30 s", () => {
  assert.equal(shouldScrobble(60, 120), true);
  assert.equal(shouldScrobble(59, 120), false);
  assert.equal(shouldScrobble(240, 900), true); // long track: 4 minutes is enough
  assert.equal(shouldScrobble(239, 900), false);
  assert.equal(shouldScrobble(15, 20), false); // too short to count
});

test("ListenBrainz body", () => {
  const b = listenBrainzBody({ artist: "A", title: "T", album: null, durationSec: 200.4 }, 1700000000.9);
  assert.deepEqual(b, { listen_type: "single", payload: [{ listened_at: 1700000000, track_metadata: { artist_name: "A", track_name: "T", additional_info: { media_player: "Nerdflix", duration: 200 } } }] });
  assert.equal(listenBrainzBody({ artist: "A", title: "T", album: "R", durationSec: 60 }, 1).payload[0].track_metadata.release_name, "R");
});

test("token sanity", () => {
  assert.equal(validToken("0b1d2c3e-aaaa-bbbb-cccc-0123456789ab"), true);
  for (const bad of ["", "short", "has space in it 123", 5, "x".repeat(200)]) assert.equal(validToken(bad), false);
});
