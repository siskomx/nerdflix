import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coverFor, findCoverFile } from "./art.js";

const ff = (...a: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...a], { timeout: 30_000 });

test("findCoverFile picks the usual names only", () => {
  assert.equal(findCoverFile(["01.flac", "Folder.JPG"]), "Folder.JPG");
  assert.equal(findCoverFile(["cover.png"]), "cover.png");
  assert.equal(findCoverFile(["scan001.jpg", "notes.txt"]), undefined);
});

test("coverFor: embedded picture, folder image, none; cached", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hmp-art-")), cache = join(dir, "cache");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(cache);
  const picture = join(dir, "embedded.jpg");
  ff("-f", "lavfi", "-i", "color=c=red:s=64x64:d=1", "-frames:v", "1", "-threads", "1", picture);
  ff("-f", "lavfi", "-i", "sine=duration=1", "-i", picture, "-map", "0:a", "-map", "1:v", "-c:a", "flac", "-c:v", "copy", "-disposition:v", "attached_pic", join(dir, "emb.flac"));
  const cover = join(cache, "1.jpg");
  const concurrent = await Promise.all(Array.from({ length: 3 }, () => coverFor(cache, 1, join(dir, "emb.flac"))));
  assert.deepEqual(concurrent, [cover, cover, cover]);
  assert.ok(statSync(cover).size > 0);
  assert.deepEqual(readdirSync(cache), ["1.jpg"]);

  const album = join(dir, "album"); mkdirSync(album);
  ff("-f", "lavfi", "-i", "sine=duration=1", join(album, "plain.flac"));
  assert.equal(await coverFor(cache, 2, join(album, "plain.flac")), undefined); // no art anywhere
  assert.ok(existsSync(join(cache, "2.none")));
  ff("-f", "lavfi", "-i", "color=c=blue:s=32x32", "-frames:v", "1", join(album, "cover.jpg"));
  assert.equal(await coverFor(cache, 2, join(album, "plain.flac")), undefined); // remembered as none
  assert.ok(await coverFor(cache, 3, join(album, "plain.flac"))); // another track in the folder finds cover.jpg
});
