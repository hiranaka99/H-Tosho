/**
 * Phrases for a Doujin Provider whose index has none (Hitomi): All sources
 * searches the phrase's words there and checks the results here.
 *
 * Text is compared after Unicode normalization, ignoring case and reading
 * punctuation as spaces, on whole words. Each title, tag and name is compared
 * on its own, so a phrase never matches across two of them.
 */

import type { DoujinSearchResult } from "../downloader/types.js";

/** The phrases a search's results must, and must not, contain. */
export interface PhraseCheck {
  required: string[];
  excluded: string[];
}

const NOT_IN_WORDS = /[^\p{L}\p{N}\p{M}]+/u;

/** The words of a text after Unicode normalization, without its punctuation. */
export function wordsOf(text: string): string[] {
  return text.normalize("NFKC").split(NOT_IN_WORDS).filter(Boolean);
}

/** A text's words with a space around each, so a match is of whole words. */
const comparable = (text: string): string =>
  ` ${wordsOf(text).join(" ").toLowerCase()} `;

/** Whether a result contains every required phrase and no excluded one. */
export function phraseMatcher(
  check: PhraseCheck
): (result: DoujinSearchResult) => boolean {
  const required = check.required.map(comparable);
  const excluded = check.excluded.map(comparable);
  return (result) => {
    const texts = [
      result.title,
      result.titleAlt ?? "",
      ...result.tags,
      ...(result.parodies ?? []),
      ...(result.characters ?? []),
      ...result.artists,
      ...(result.groups ?? []),
      ...(result.searchText ?? []),
    ].map(comparable);
    const contains = (phrase: string) =>
      texts.some((text) => text.includes(phrase));
    return required.every(contains) && !excluded.some(contains);
  };
}
