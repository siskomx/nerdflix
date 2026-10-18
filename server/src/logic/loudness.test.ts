import test from "node:test";
import assert from "node:assert/strict";
import { gainFromLufs, parseLoudnorm, parseReplayGain } from "./loudness.js";

test("ReplayGain tag values", () => {
  assert.equal(parseReplayGain("-6.54 dB"), -6.54);
  assert.equal(parseReplayGain("+2.1 dB"), 2.1);
  assert.equal(parseReplayGain("3"), 3);
  assert.equal(parseReplayGain("loud"), undefined);
  assert.equal(parseReplayGain(undefined), undefined);
  assert.equal(parseReplayGain("+40 dB"), 6); // clamped
});

test("gain from measured loudness targets -18 LUFS", () => {
  assert.equal(gainFromLufs(-10), -8);
  assert.equal(gainFromLufs(-23.5), 5.5);
  assert.equal(gainFromLufs(-60), 6);
  assert.equal(gainFromLufs(Number.NaN), undefined);
});

test("loudnorm stderr: picks input_i, ignores noise, silent files give nothing", () => {
  const err = `ffmpeg version 7\n[Parsed_loudnorm_0 @ 0x1]\n{\n\t"input_i" : "-14.20",\n\t"input_tp" : "-0.10",\n\t"input_lra" : "5.60"\n}\n`;
  assert.equal(parseLoudnorm(err), -3.8);
  assert.equal(parseLoudnorm('{ "input_i" : "-inf" }'), undefined);
  assert.equal(parseLoudnorm("no json here"), undefined);
});
