/**
 * Normalizes a keyword or a comment so they can be compared:
 * lowercase, no accents, no punctuation or emojis, single spaces.
 * It is the same function the engine uses when a comment arrives.
 */
export function normalizeKeyword(input: string): string {
  return input
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/** Whole-word "contains": "link" matches "send me the link!" but not "linkedin". */
export function matchesKeyword(text: string, keyword: string): boolean {
  const t = ` ${normalizeKeyword(text)} `
  const k = normalizeKeyword(keyword)
  return k.length > 0 && t.includes(` ${k} `)
}

/** Edits between two words: a letter added, missing, changed or swapped with the next one counts as 1. */
function edits(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  return d[a.length][b.length]
}

/** Longer texts are a conversation, not someone asking for the keyword. */
const TYPO_MAX_WORDS = 3

/**
 * The keyword with a typo: "sierre" or "cierrre" for "cierre". Only in short texts and for
 * single words of 5 letters or more, because in short ones a letter makes another word.
 * One wrong letter is allowed, two from 8 letters on.
 */
export function almostMatchesKeyword(text: string, keyword: string): boolean {
  const k = normalizeKeyword(keyword)
  if (k.length < 5 || k.includes(" ")) return false
  const words = normalizeKeyword(text).split(" ")
  if (words.length > TYPO_MAX_WORDS) return false
  const max = k.length >= 8 ? 2 : 1
  return words.some((w) => Math.abs(w.length - k.length) <= max && edits(w, k) <= max)
}
