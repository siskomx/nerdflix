import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureLoudness, probeFiles } from "./jobs.js";
import { libraryIssues, openDb, scan } from "./library.js";

test("measureLoudness: real ffmpeg, quiet tone gets a boost, result stored once", async () => {
  const root = mkdtempSync(join(tmpdir(), "hmp-loud-"));
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-af", "volume=-30dB", join(root, "quiet.wav")]);
  const db = openDb(":memory:");
  scan(root, db);
  assert.equal(await measureLoudness(db), 1);
  const r = db.prepare("SELECT gain, gain_src FROM media").get() as { gain: number; gain_src: string };
  assert.equal(r.gain_src, "measured");
  assert.ok(r.gain > 5 && r.gain <= 6, `gain ${r.gain}`); // about -33 LUFS: needs well over +6 dB, clamped to +6
  assert.equal(await measureLoudness(db), 0); // not measured again
});

test("probeFiles flags a cut-short mp4 as an incomplete-file issue and leaves a whole one alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "hmp-partial-")), whole = join(root, "Whole (2020).mp4");
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=3", "-c:v", "libx264", "-movflags", "+faststart", whole]);
  const bytes = readFileSync(whole);
  writeFileSync(join(root, "Cut (2021).mp4"), bytes.subarray(0, bytes.length - 500)); // faststart: the header is intact, the media data ends early
  const db = openDb(":memory:");
  scan(root, db);
  await probeFiles(db);
  assert.deepEqual(libraryIssues(db).filter((i) => i.kind === "partial").map((i) => i.title), ["Cut"]);
});
