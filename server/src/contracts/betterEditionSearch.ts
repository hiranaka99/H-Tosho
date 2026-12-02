/**
 * What a Better Edition Search reports when it completes: the result of its
 * Task, shared with the web's Tasks page. Pure module.
 */

import { isDoujinSource, type DoujinSource } from "./doujin.js";
import { doujinProviderDescriptors } from "./doujinProviders/index.js";
import {
  arrayOf,
  isNonNegativeInteger,
  isStringArray,
  objectOf,
  optional,
  type Guard,
} from "./guards.js";

/** How many results one query reads at most; an artist with more is named in the summary. */
export const BETTER_EDITION_RESULT_LIMIT = 100;

/** How long a completed query spares an Owned Copy from being searched for again on that Doujin Provider. */
export const BETTER_EDITION_MEMORY_DAYS = 30;

/** What one Doujin Provider's lane covered. */
export interface BetterEditionSearchProviderSummary {
  source: DoujinSource;
  /** Artists with at least one completed query on this Doujin Provider. */
  artistsSearched: number;
  /**
   * Artists skipped because every Owned Copy of theirs was searched on this
   * Doujin Provider in the last 30 days. Left out when there are none.
   */
  artistsRecentlySearched?: number;
  /** Artists whose results were cut at the result limit, as the Owned Copies name them. */
  limitReached: string[];
}

export interface BetterEditionSearchSummary {
  /** One entry per Doujin Provider searched, in a fixed order. */
  providers: BetterEditionSearchProviderSummary[];
  /** Galleries stored as finds for the first time by this search. */
  newFinds: number;
  /** Owned Copies in scope that were not searched for lack of title or artist metadata. */
  missingMetadata: number;
}

const isSummary: Guard<BetterEditionSearchSummary> = objectOf({
  providers: arrayOf(
    objectOf({
      source: isDoujinSource,
      artistsSearched: isNonNegativeInteger,
      artistsRecentlySearched: optional(isNonNegativeInteger),
      limitReached: isStringArray,
    })
  ),
  newFinds: isNonNegativeInteger,
  missingMetadata: isNonNegativeInteger,
});

/** A Task's recorded result as a Better Edition Search summary, or null when it is not one. */
export function readBetterEditionSearchSummary(
  result: unknown
): BetterEditionSearchSummary | null {
  return isSummary(result) ? result : null;
}

/** "1 new find", "3 new finds" or "No new finds". */
export function newFindsLabel(newFinds: number): string {
  if (newFinds === 0) return "No new finds";
  return `${newFinds} new ${newFinds === 1 ? "find" : "finds"}`;
}

const name = (source: DoujinSource) => doujinProviderDescriptors[source].name;

/** The summary as the Tasks page states it, one statement per entry. */
export function describeBetterEditionSearch(
  summary: BetterEditionSearchSummary
): string[] {
  const lines = summary.providers.map(
    ({ source, artistsSearched, artistsRecentlySearched }) =>
      `${name(source)}: ${artistsSearched} ${artistsSearched === 1 ? "artist" : "artists"} searched${artistsRecentlySearched ? `, ${artistsRecentlySearched} skipped as recently searched` : ""}`
  );
  lines.push(newFindsLabel(summary.newFinds));
  if (summary.missingMetadata > 0)
    lines.push(
      `${summary.missingMetadata} ${summary.missingMetadata === 1 ? "copy" : "copies"} not searched for lack of title or artist metadata`
    );
  for (const { source, limitReached } of summary.providers)
    if (limitReached.length)
      lines.push(
        `${name(source)} has more than ${BETTER_EDITION_RESULT_LIMIT} results for ${limitReached.join(", ")}; only the first ${BETTER_EDITION_RESULT_LIMIT} were read`
      );
  return lines;
}
