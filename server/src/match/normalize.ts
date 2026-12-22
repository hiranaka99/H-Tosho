/**
 * Title normalization utilities for the auto-matcher.
 * Converts arbitrary manga/comic series titles into a canonical comparable
 * form, plus a pure-JS Levenshtein implementation (no native deps).
 */

/**
 * A marker word starts here: "ep" in "Step" and "DEEP3" is not one. A kana or
 * kanji title may touch its marker ("マメバスvol.3").
 */
const WORD_START = "(?<![\\p{Script=Latin}\\p{M}\\p{N}])";
/** What separates a marker from the title. Bounded, so odd titles stay cheap. */
const BEFORE_MARKER = "[\\s,:(\\[_-]{0,8}";
/** Release tags after a marker, such as "(Digital) [Group]", up to the end. */
const TAGS_TO_END =
  "(?:\\s{0,8}(?:\\([^)]*\\)|\\[[^\\]]*\\]|\\{[^}]*\\}))*\\s*$";

/** Trailing volume, chapter, episode or issue markers: "Vol. 3", "Ch. 1-5", "No. 5", "#5", "(12)". */
const VOLUME_MARKERS = [
  new RegExp(
    `${BEFORE_MARKER}${WORD_START}(?:(?:volume|vol|chapter|ch|episode|ep|issue)\\.?|no\\.)\\s*\\d+(?:[.~–-]\\d+)*\\.?[)\\]]?${TAGS_TO_END}`,
    "iu"
  ),
  new RegExp(
    `\\s{0,8}(?:\\(\\d{1,4}\\)|\\[\\d{1,4}\\]|#\\s*\\d+)${TAGS_TO_END}`,
    "u"
  ),
];
/** A trailing part marker: "Part 2", "(Part 2)". */
const PART_MARKER = new RegExp(
  `${BEFORE_MARKER}${WORD_START}part\\.?\\s*\\d+\\.?[)\\]]?${TAGS_TO_END}`,
  "iu"
);
/** A trailing number on its own, which may be a volume or a part. */
const BARE_NUMBER = new RegExp(`\\s{1,8}(\\d{1,4})${TAGS_TO_END}`, "u");
/** A part named anywhere in the title: "Part 4: Diamond Is Unbreakable". */
const PART_ANYWHERE = new RegExp(
  `[(\\[]?${WORD_START}part\\.?\\s*(\\d+)(?![\\p{L}\\p{N}])[)\\]]?`,
  "giu"
);

/** Remove a marker, unless it is all the title has ("No. 6", "The 100"). */
function dropMarker(title: string, marker: RegExp): string {
  const rest = title.replace(marker, "");
  return rest !== title && hasTitleWords(rest) ? rest : title;
}

function dropVolumeMarkers(title: string): string {
  let current = title;
  for (;;) {
    const next = VOLUME_MARKERS.reduce(dropMarker, current);
    if (next === current) return current;
    current = next;
  }
}

/**
 * Remove trailing volume, chapter, issue and part markers: "Vol. 3",
 * "Chapter 12", "#5", "12", "(12)", "Part 2". A marker followed by more words
 * is part of the title and stays.
 */
export function stripVolumeMarkers(title: string): string {
  const text = dropVolumeMarkers(title);
  const withoutPart = dropMarker(text, PART_MARKER);
  return dropVolumeMarkers(
    withoutPart === text ? dropMarker(text, BARE_NUMBER) : withoutPart
  );
}

/** Lowercase, remove punctuation and collapse whitespace. */
function plainWords(raw: string): string {
  return (
    raw
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "") // strip diacritics
      // NFKD also takes voiced kana and Hangul syllables apart.
      .normalize("NFC")
      .replace(/&/g, " and ")
      .replace(/['"\u2018\u2019\u201c\u201d]/g, "")
      .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * Lowercase, remove punctuation, collapse whitespace, strip quotes/brackets.
 * Letters and digits of every script are kept: a title written in kana, kanji,
 * Hangul or Cyrillic is compared by those letters, not by whatever Latin
 * letters happen to stand next to them. Only a blank title comes back empty:
 * one that is all brackets or punctuation ("[Oshi no Ko]", "!!") keeps them.
 */
export function normalizeTitle(raw: string): string {
  return (
    plainWords(
      // Full-width brackets are brackets too.
      raw
        .normalize("NFKC")
        .replace(/\[[^\]]*\]/g, " ")
        .replace(/\{[^}]*\}/g, " ")
        .replace(/\([^)]*\)/g, " ")
    ) ||
    plainWords(raw) ||
    raw.trim().toLowerCase()
  );
}

/** Common romanized-variant aliases for cross-provider equivalence. */
const ALIASES: Record<string, string> = {
  no: "",
  the: "",
  a: "",
  an: "",
  gaiden: "side story",
  monogatari: "story",
  denki: "electric",
  sai: "",
};

/** Words with aliases applied; a title of nothing but dropped words keeps them. */
export function canonicalize(normalized: string): string {
  const words = normalized.split(" ");
  const kept = words
    .map((w) => (ALIASES[w] !== undefined ? ALIASES[w] : w))
    .filter((w) => w.length > 0);
  return (kept.length ? kept : words).toSorted().join(" ");
}

/** Whether anything is left to compare once articles and the like are dropped. */
function hasTitleWords(title: string): boolean {
  return plainWords(title)
    .split(" ")
    .some((w) => w.length > 0 && ALIASES[w] !== "");
}

/**
 * Classic Levenshtein edit distance (single Int32Array row with prefix/suffix trimming).
 */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let start = 0;
  let aEnd = a.length;
  let bEnd = b.length;
  while (
    start < aEnd &&
    start < bEnd &&
    a.charCodeAt(start) === b.charCodeAt(start)
  )
    start++;
  while (
    aEnd > start &&
    bEnd > start &&
    a.charCodeAt(aEnd - 1) === b.charCodeAt(bEnd - 1)
  ) {
    aEnd--;
    bEnd--;
  }
  let aLen = aEnd - start;
  let bLen = bEnd - start;
  if (aLen === 0) return bLen;
  if (bLen === 0) return aLen;

  let s1 = a;
  let s2 = b;
  if (aLen < bLen) {
    s1 = b;
    s2 = a;
    [aLen, bLen] = [bLen, aLen];
  }

  const row = new Int32Array(bLen + 1);
  for (let j = 0; j <= bLen; j++) row[j] = j;
  for (let i = 1; i <= aLen; i++) {
    let prevDiag = i - 1;
    row[0] = i;
    const ch1 = s1.charCodeAt(start + i - 1);
    for (let j = 1; j <= bLen; j++) {
      const temp = row[j];
      if (ch1 === s2.charCodeAt(start + j - 1)) {
        row[j] = prevDiag;
      } else {
        let min = temp < row[j - 1] ? temp : row[j - 1];
        if (prevDiag < min) min = prevDiag;
        row[j] = min + 1;
      }
      prevDiag = temp;
    }
  }
  return row[bLen];
}

/** 0..1 similarity (1 = identical). */
export function similarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

/** The forms of one title that comparisons need. */
interface TitleForms {
  /** Without markers. */
  canonical: string;
  /** Every word as written, markers and bracketed text included. */
  original: string;
  /** The part the title names, or null: "Part 4", or a number at its end. */
  part: number | null;
  /** Without volume markers, with the part as a bare number. */
  numbered: string;
  /** The titles on either side of a separator, canonical. */
  segments: string[];
}

const FORMS_CACHE_MAX = 2048;
const formsCache = new Map<string, TitleForms>();

function readTitle(raw: string): TitleForms {
  const canonical = canonicalize(normalizeTitle(stripVolumeMarkers(raw)));
  const text = dropVolumeMarkers(raw);
  const named = [...raw.matchAll(PART_ANYWHERE)].at(-1)?.[1];
  const bare = named === undefined ? BARE_NUMBER.exec(text)?.[1] : undefined;
  const number = named ?? bare;
  const part = number === undefined ? null : Number(number);
  const unnumbered =
    named === undefined
      ? text.replace(BARE_NUMBER, "")
      : text.replace(PART_ANYWHERE, " ");
  return {
    canonical,
    original: plainWords(raw) || raw.trim().toLowerCase(),
    part,
    numbered:
      part === null
        ? canonical
        : canonicalize(`${normalizeTitle(unnumbered)} ${part}`.trim()),
    segments: titleSearchParts(raw).map((segment) =>
      canonicalize(normalizeTitle(stripVolumeMarkers(segment)))
    ),
  };
}

function titleForms(raw: string): TitleForms {
  const hit = formsCache.get(raw);
  if (hit !== undefined) {
    formsCache.delete(raw);
    formsCache.set(raw, hit);
    return hit;
  }
  const value = readTitle(raw);
  if (formsCache.size >= FORMS_CACHE_MAX) {
    const oldest = formsCache.keys().next().value;
    if (oldest !== undefined) formsCache.delete(oldest);
  }
  formsCache.set(raw, value);
  return value;
}

/**
 * Strip volume markers, normalize and canonicalize a title into its
 * comparable form.
 */
export function canonicalTitle(raw: string): string {
  return titleForms(raw).canonical;
}

/**
 * Separator-delimited parts of a series name, for fallback provider searches.
 * Kavita names often concatenate title + subtitle ("Aizome - Fill With LOVE")
 * and provider title search matches per title field — the compound string
 * matches nothing while each part does. Returns trimmed unique parts (>= 3
 * chars, max 3); empty when the name has no separator to split on.
 */
export function titleSearchParts(raw: string): string[] {
  const stripped = stripVolumeMarkers(raw).trim();
  const parts = stripped
    .split(/\s+[-–—]+\s*|\s*[:|]\s*/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 3);
  return [...new Set(parts)].slice(0, 3);
}

/** The most a title contained in a longer one can score. */
const CONTAINED_MAX = 0.92;

/** Score two already-canonicalized titles (see canonicalTitle). */
export function scoreCanonical(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const ta = new Set(a.split(" "));
  const tb = new Set(b.split(" "));

  // Token containment: every token of the shorter title appears in the other.
  // (Substring containment is unsafe: titles that normalize to fragments like
  // "re" would match inside unrelated words such as "harem".)
  // It scores by how much of the longer title it covers.
  const [small, large] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  let inter = 0;
  for (const w of small) {
    if (large.has(w)) inter++;
  }
  if (inter === small.size)
    return Math.min(
      CONTAINED_MAX,
      [...small].join("").length / [...large].join("").length
    );

  const jaccard = inter / (ta.size + tb.size - inter || 1);
  const lev = similarity(a, b);
  return Math.max(0.5 * lev + 0.5 * jaccard, Math.min(lev, jaccard) * 0.95);
}

/** Minimum combined score for a match to be worth suggesting. */
export const AUTO_MATCH_THRESHOLD = 0.72;

/**
 * Minimum score for an exact or near-exact title. A match applied without a
 * person choosing it needs more than this: see `autoMatch()`'s `certain`.
 */
export const CERTAIN_TITLE_SCORE = 0.97;

export interface TitleComparison {
  /** 0..1; 1 only when the titles are equal once markers are removed. */
  score: number;
  /** 0..1 for the titles as written, markers included. Separates equal scores. */
  originalScore: number;
  /**
   * Whether the titles name the same part ("Part 4", or a number at the end).
   * "one-sided" when only one names a part, "none" when neither does.
   */
  partNumbers: "same" | "different" | "one-sided" | "none";
}

function comparePartNumbers(
  a: TitleForms,
  b: TitleForms
): TitleComparison["partNumbers"] {
  if (a.part === null && b.part === null) return "none";
  if (a.part === null || b.part === null) return "one-sided";
  return a.part === b.part ? "same" : "different";
}

/**
 * Compare two titles by:
 *  - exact canonical match (1.0)
 *  - containment (how much of the longer title the shorter one covers)
 *  - token Jaccard
 *  - Levenshtein similarity
 * When both name a part, the part counts as a word of the title. A title that
 * is the whole of the other's title or subtitle ("Aizome" in "Aizome - Fill
 * With LOVE") is always worth suggesting, unless their parts differ.
 */
export function compareTitles(one: string, other: string): TitleComparison {
  const a = titleForms(one);
  const b = titleForms(other);
  const partNumbers = comparePartNumbers(a, b);
  const bothNumbered = partNumbers === "same" || partNumbers === "different";
  let score = bothNumbered
    ? scoreCanonical(a.numbered, b.numbered)
    : scoreCanonical(a.canonical, b.canonical);
  if (
    score < 1 &&
    partNumbers !== "different" &&
    (a.segments.includes(b.canonical) || b.segments.includes(a.canonical))
  )
    score = Math.max(
      score,
      AUTO_MATCH_THRESHOLD + (CONTAINED_MAX - AUTO_MATCH_THRESHOLD) * score
    );
  return {
    score,
    originalScore: scoreCanonical(a.original, b.original),
    partNumbers,
  };
}

/** The confidence shown for a match between two titles. */
export function titleScore(
  kavitaTitle: string,
  candidateTitle: string
): number {
  return compareTitles(kavitaTitle, candidateTitle).score;
}
