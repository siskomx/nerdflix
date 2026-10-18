import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PREFS, normLang, parsePrefsUpdate, pickAudio, pickSubtitle } from "./langpolicy.js";
import type { Track } from "./probe.js";

const a = (index: number, lang?: string, extra: Partial<Track> = {}): Track => ({ index, codec: "aac", lang, ...extra });
const s = (index: number, lang?: string, extra: Partial<Track> = {}): Track => ({ index, codec: "subrip", lang, text: true, ...extra });

test("normLang folds 639-2 to 639-1 and drops undetermined", () => {
  assert.equal(normLang("eng"), "en"); assert.equal(normLang("fre"), "fr"); assert.equal(normLang("fra"), "fr");
  assert.equal(normLang("en-US"), "en"); assert.equal(normLang("und"), undefined); assert.equal(normLang(undefined), undefined);
});

test("pickAudio: default mode leaves the choice to the file", () => {
  assert.equal(pickAudio([a(1, "fre"), a(2, "eng")], { audioMode: "default", audioLang: "en" }), undefined);
});

test("pickAudio: language mode picks the language, never commentary, falls back to undefined", () => {
  const tracks = [a(1, "fre", { default: true }), a(2, "eng", { title: "Director's Commentary" }), a(3, "eng"), a(4, "eng", { title: "Audio Description" })];
  assert.equal(pickAudio(tracks, { audioMode: "language", audioLang: "en" })?.index, 3);
  assert.equal(pickAudio([a(1, "fre"), a(2, "eng", { title: "commentary" })], { audioMode: "language", audioLang: "en" }), undefined);
  assert.equal(pickAudio(tracks, { audioMode: "language", audioLang: "ja" }), undefined);
});

test("pickAudio: original mode uses the title's original language", () => {
  const tracks = [a(1, "eng", { default: true }), a(2, "jpn")];
  assert.equal(pickAudio(tracks, { audioMode: "original", audioLang: "en" }, "ja")?.index, 2);
  assert.equal(pickAudio(tracks, { audioMode: "original", audioLang: "en" }, null), undefined);
});

test("pickSubtitle: off and unlearned 'learn' show nothing", () => {
  const subs = [s(5, "eng")];
  assert.equal(pickSubtitle(subs, a(1, "jpn"), { ...DEFAULT_PREFS, subMode: "off" }), undefined);
  assert.equal(pickSubtitle(subs, a(1, "jpn"), { ...DEFAULT_PREFS, subMode: "learn" }), undefined);
});

test("pickSubtitle: foreign shows subs only when audio is not my language", () => {
  const subs = [s(5, "eng")]; const p = { ...DEFAULT_PREFS, subMode: "foreign" as const };
  assert.equal(pickSubtitle(subs, a(1, "jpn"), p)?.index, 5);
  assert.equal(pickSubtitle(subs, a(1, "eng"), p), undefined);
  assert.equal(pickSubtitle(subs, a(1), p), undefined); // unknown audio language: do not guess
});

test("pickSubtitle: always, prefers full over SDH over forced; learn follows the last pick", () => {
  const subs = [s(3, "eng", { forced: true }), s(4, "eng", { sdh: true }), s(5, "eng")];
  assert.equal(pickSubtitle(subs, a(1, "eng"), { ...DEFAULT_PREFS, subMode: "always" })?.index, 5);
  assert.equal(pickSubtitle([s(3, "eng", { forced: true }), s(4, "eng", { sdh: true })], a(1, "eng"), { ...DEFAULT_PREFS, subMode: "always" })?.index, 4);
  assert.equal(pickSubtitle([s(7, "spa")], a(1, "eng"), { ...DEFAULT_PREFS, subMode: "learn", subLearned: "es" })?.index, 7);
  assert.equal(pickSubtitle([s(7, "spa")], a(1, "eng"), { ...DEFAULT_PREFS, subMode: "learn", subLearned: "off" }), undefined);
  assert.equal(pickSubtitle([{ ...s(8, "eng"), text: false }], a(1, "jpn"), { ...DEFAULT_PREFS, subMode: "always" }), undefined); // bitmap
});

test("parsePrefsUpdate validates", () => {
  assert.deepEqual(parsePrefsUpdate({ audioMode: "language", audioLang: "fr", subLearned: "off" }), { audioMode: "language", audioLang: "fr", subLearned: "off" });
  for (const bad of [null, { audioMode: "x" }, { subMode: 1 }, { audioLang: "english" }, { subLearned: "xx1" }]) assert.equal(typeof parsePrefsUpdate(bad), "string");
});
