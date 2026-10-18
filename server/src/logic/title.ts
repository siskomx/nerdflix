const ROMAN: Record<string, string> = { ii: "2", iii: "3", iv: "4", v: "5", vi: "6", vii: "7", viii: "8", ix: "9", x: "10" };
// "i" is deliberately absent: far more often the pronoun than a numeral.

/** Canonical key for comparing titles: case, accents, punctuation, leading article and roman numerals folded. */
export function normalizeTitle(s: string): string {
  const words = s
    .normalize("NFD").replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > 1 && ["the", "a", "an"].includes(words[0])) words.shift();
  return words.map((w, i) => (i > 0 && ROMAN[w]) || w).join(" ");
}
