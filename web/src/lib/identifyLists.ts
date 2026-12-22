/**
 * One value of a comma-joined list as the Identify dialog compares it. Case
 * and punctuation placement do not count ("Girl's Love" is "Girls' Love");
 * letters and digits of every script do, so a name written in kana, kanji,
 * Hangul or Cyrillic is a value like any other.
 */
const listKey = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
const listParts = (list: string) =>
  list.split(",").map(listKey).filter(Boolean);

/** Compare distinct normalized values, ignoring order and repeated entries. */
export function listsDiffer(current: string, candidate: string): boolean {
  const have = new Set(listParts(current));
  const offered = new Set(listParts(candidate));
  if (have.size !== offered.size) return true;
  for (const part of have) if (!offered.has(part)) return true;
  return false;
}
