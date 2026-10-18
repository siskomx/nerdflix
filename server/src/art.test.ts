import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coverFor, findCoverFile } from "./art.js";

const ff = (...a: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...a]);

test("findCoverFile picks the usual names only", () => {
  assert.equal(findCoverFile(["01.flac", "Folder.JPG"]), "Folder.JPG");
  assert.equal(findCoverFile(["cover.png"]), "cover.png");
  assert.equal(findCoverFile(["scan001.jpg", "notes.txt"]), undefined);
});

test("coverFor: embedded picture, folder image, none; cached", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hmp-art-")), cache = join(dir, "cache");
  mkdirSync(cache);
  ff("-f", "lavfi", "-i", "sine=duration=1", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-map", "0", "-map", "1", "-frames:v", "1", "-c:a", "flac", "-c:v", "mjpeg", "-disposition:v", "attached_pic", join(dir, "emb.flac"));
  assert.ok(await coverFor(cache, 1, join(dir, "emb.flac")));
  assert.ok(existsSync(join(cache, "1.jpg")));

  const album = join(dir, "album"); mkdirSync(album);
  ff("-f", "lavfi", "-i", "sine=duration=1", join(album, "plain.flac"));
  assert.equal(await coverFor(cache, 2, join(album, "plain.flac")), undefined); // no art anywhere
  assert.ok(existsSync(join(cache, "2.none")));
  ff("-f", "lavfi", "-i", "color=c=blue:s=32x32", "-frames:v", "1", join(album, "cover.jpg"));
  assert.equal(await coverFor(cache, 2, join(album, "plain.flac")), undefined); // remembered as none
  assert.ok(await coverFor(cache, 3, join(album, "plain.flac"))); // another track in the folder finds cover.jpg
});
