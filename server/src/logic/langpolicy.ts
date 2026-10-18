import type { Track } from "./probe.js";

export type AudioMode = "default" | "language" | "original";
export type SubMode = "off" | "foreign" | "always" | "learn";

export interface LangPrefs { audioMode: AudioMode; audioLang: string; subMode: SubMode; subLang: string; subLearned?: string }

export const DEFAULT_PREFS: LangPrefs = { audioMode: "default", audioLang: "en", subMode: "learn", subLang: "en" };

// ffprobe reports ISO 639-2 (eng, fre/fra), TMDB and the UI use 639-1 (en, fr). Fold both to 639-1 for the common languages.
const THREE_TO_TWO: Record<string, string> = {
  eng: "en", fre: "fr", fra: "fr", spa: "es", ger: "de", deu: "de", ita: "it", por: "pt", rus: "ru", jpn: "ja", kor: "ko",
  chi: "zh", zho: "zh", ara: "ar", hin: "hi", dut: "nl", nld: "nl", swe: "sv", nor: "no", dan: "da", fin: "fi", pol: "pl",
  tur: "tr", heb: "he", gre: "el", ell: "el", cze: "cs", ces: "cs", hun: "hu", tha: "th", vie: "vi", ukr: "uk", rum: "ro", ron: "ro",
};

export function normLang(code?: string | null): string | undefined {
  if (!code) return undefined;
  const c = code.toLowerCase().split(/[-_]/)[0];
  if (c === "und" || c === "mis" || c === "mul" || c === "zxx") return undefined;
  return THREE_TO_TWO[c] ?? c;
}

const AUX_TITLE = /commentary|description|descriptive|audio desc|narrat/i;
const isAux = (t: Track) => AUX_TITLE.test(t.title ?? "");

const sameLang = (a?: string | null, b?: string | null) => { const x = normLang(a), y = normLang(b); return !!x && x === y; };

/**
 * Audio track to start with, or undefined to keep the file's own default. Commentary and description tracks are never picked.
 * `original` is the title's original language (TMDB, 639-1) for the "original" mode.
 */
export function pickAudio(audio: Track[], p: Pick<LangPrefs, "audioMode" | "audioLang">, original?: string | null): Track | undefined {
  const target = p.audioMode === "language" ? p.audioLang : p.audioMode === "original" ? original : undefined;
  if (!target) return undefined;
  const hits = audio.filter((a) => !isAux(a) && sameLang(a.lang, target));
  return hits.find((a) => a.default) ?? hits[0];
}

/** Subtitle track to show at start, or undefined for none. Only text tracks (bitmap ones cannot be shown yet). */
export function pickSubtitle(subs: Track[], audio: Track | undefined, p: LangPrefs): Track | undefined {
  const target = p.subMode === "learn" ? (p.subLearned && p.subLearned !== "off" ? p.subLearned : undefined) : p.subMode === "off" ? undefined : p.subLang;
  if (!target) return undefined;
  if (p.subMode === "foreign" && (!normLang(audio?.lang) || sameLang(audio?.lang, p.subLang))) return undefined;
  const hits = subs.filter((s) => s.text && sameLang(s.lang, target));
  return hits.find((s) => !s.forced && !s.sdh) ?? hits.find((s) => !s.forced) ?? hits[0];
}

const AUDIO_MODES = ["default", "language", "original"], SUB_MODES = ["off", "foreign", "always", "learn"];
const LANG = /^[a-z]{2,3}$/;

/** Validate a partial settings update from the API; returns only accepted fields, or an error string. */
export function parsePrefsUpdate(b: unknown): Partial<LangPrefs> | string {
  if (!b || typeof b !== "object") return "body must be an object";
  const o = b as Record<string, unknown>, out: Partial<LangPrefs> = {};
  if (o.audioMode !== undefined) { if (!AUDIO_MODES.includes(o.audioMode as string)) return "bad audioMode"; out.audioMode = o.audioMode as AudioMode; }
  if (o.subMode !== undefined) { if (!SUB_MODES.includes(o.subMode as string)) return "bad subMode"; out.subMode = o.subMode as SubMode; }
  for (const k of ["audioLang", "subLang"] as const) if (o[k] !== undefined) { if (typeof o[k] !== "string" || !LANG.test(o[k] as string)) return `bad ${k}`; out[k] = o[k] as string; }
  if (o.subLearned !== undefined) { if (typeof o.subLearned !== "string" || !(o.subLearned === "off" || LANG.test(o.subLearned))) return "bad subLearned"; out.subLearned = o.subLearned; }
  return out;
}
