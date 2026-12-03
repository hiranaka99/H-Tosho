/**
 * What a Better Edition Search shares with the web: the finds it stored, as
 * the Better editions tab lists them, the libraries ticked there, and what it
 * reports when it completes (the result of its Task, read by the Tasks page).
 * Pure module.
 */

import { isDoujinSource, type DoujinSource } from "./doujin.js";
import { doujinProviderDescriptors } from "./doujinProviders/index.js";
import {
  arrayOf,
  isNonNegativeInteger,
  isNumber,
  isPositiveId,
  isRecord,
  isString,
  isStringArray,
  nullable,
  objectOf,
  optional,
  type Guard,
} from "./guards.js";

/**
 * An Owned Copy a gallery improves on, as the Better Edition check reports it
 * and a find stores it; `path` is its archive, when it has one.
 */
export interface OwnedCopyRef {
  title: string;
  path?: string;
  source: string;
  galleryId: string;
}

/** A stored find: a gallery that is a Better Edition of Owned Copies. */
export interface BetterEditionFind {
  source: DoujinSource;
  galleryId: string;
  title: string;
  artists: string[];
  language: string | null;
  pageCount: number | null;
  /** Raw inside the server; a route makes it public on the way out. */
  coverUrl: string | null;
  /** The gallery's own link on its Doujin Provider. */
  url: string | null;
  /** ISO 8601 time of the search that first found the gallery. */
  foundAt: string;
  /** The Owned Copies the gallery improves on, as the Better Edition check reported them. */
  ownedCopies: OwnedCopyRef[];
}

/**
 * The two lists a stored find can be in: waiting to be reviewed, or dismissed
 * by the user. A find is in exactly one of them while it is listed at all.
 */
export const BETTER_EDITION_FIND_VIEWS = ["waiting", "dismissed"] as const;
export type BetterEditionFindView = (typeof BETTER_EDITION_FIND_VIEWS)[number];

/** A find as dismissing and restoring name it: its Doujin Provider and gallery ID. */
export interface BetterEditionFindRef {
  source: DoujinSource;
  galleryId: string;
}

/** One page of the finds in a view, newest first. */
export interface BetterEditionFindPage {
  items: BetterEditionFind[];
  /** How many finds the view holds in all, whatever the page. */
  total: number;
}

export const isOwnedCopyRefs: Guard<OwnedCopyRef[]> = arrayOf(
  objectOf({
    title: isString,
    source: isString,
    galleryId: isString,
    path: optional(isString),
  })
);

export const isBetterEditionFindPage: Guard<BetterEditionFindPage> = objectOf({
  items: arrayOf(
    objectOf({
      source: isDoujinSource,
      galleryId: isString,
      title: isString,
      artists: isStringArray,
      language: nullable(isString),
      pageCount: nullable(isNumber),
      coverUrl: nullable(isString),
      url: nullable(isString),
      foundAt: isString,
      ownedCopies: isOwnedCopyRefs,
    })
  ),
  total: isNonNegativeInteger,
});

/** How many Kavita libraries one Better Edition Search may cover. */
export const BETTER_EDITION_LIBRARY_LIMIT = 200;

/** The Kavita libraries ticked in the Better editions tab, in the order they were saved. */
export interface BetterEditionLibraries {
  libraryIds: number[];
}

/**
 * The ticked libraries in an untrusted value, each named once, or null when
 * the value is anything but a list of library IDs under `libraryIds`.
 */
export function readTickedLibraries(
  value: unknown
): BetterEditionLibraries | null {
  if (!isRecord(value) || Object.keys(value).some((k) => k !== "libraryIds"))
    return null;
  const { libraryIds } = value;
  if (
    !Array.isArray(libraryIds) ||
    libraryIds.length > BETTER_EDITION_LIBRARY_LIMIT ||
    !libraryIds.every(isPositiveId)
  )
    return null;
  return { libraryIds: [...new Set(libraryIds)] };
}

export const isBetterEditionLibraries: Guard<BetterEditionLibraries> = (
  value
): value is BetterEditionLibraries => readTickedLibraries(value) !== null;

/** How many results one query reads at most; an artist with more is named in the summary. */
export const BETTER_EDITION_RESULT_LIMIT = 100;

/** How long a completed query spares an Owned Copy from being searched for again on that Doujin Provider. */
export const BETTER_EDITION_MEMORY_DAYS = 30;

/**
 * Shown by **Find better editions** while an E-Hentai account is saved, which
 * is when a search includes E-Hentai.
 */
export const BETTER_EDITION_EHENTAI_LIMIT_NOTE =
  "E-Hentai limits how fast H-Tosho can send requests. A Better Edition Search shares that limit with downloads, searches and Following, so those are slower while it runs.";

/** How many failed queries in a row stop a Doujin Provider's lane. */
export const BETTER_EDITION_FAILURES_TO_STOP = 3;

/** A lane that stopped before it had sent all its queries. */
export interface BetterEditionSearchLaneStop {
  /** Why, in plain words that complete "<Doujin Provider> stopped: …". */
  reason: string;
  /** Artists with no completed query on this Doujin Provider when it stopped; the next search picks them up. */
  artistsLeft: number;
}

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
  /**
   * Queries that failed on this Doujin Provider, when any did. Each is a
   * warning: the key is one the Tasks page reads as Needs attention.
   */
  failed?: number;
  /** Set when the lane stopped early. A stop always follows a failed query, so `failed` is set too. */
  stopped?: BetterEditionSearchLaneStop;
}

/** A Doujin Provider a search left out. That is information, never a warning. */
export interface BetterEditionSearchSkip {
  source: DoujinSource;
  /** Why, in plain words that complete "<Doujin Provider> was skipped: …". */
  reason: string;
}

export interface BetterEditionSearchSummary {
  /** One entry per Doujin Provider searched, in a fixed order. */
  providers: BetterEditionSearchProviderSummary[];
  /**
   * The Doujin Providers left out of the search, when any were. The key is
   * one the Tasks page does not read as Needs attention.
   */
  skipped?: BetterEditionSearchSkip[];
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
      failed: optional(isNonNegativeInteger),
      stopped: optional(
        objectOf({ reason: isString, artistsLeft: isNonNegativeInteger })
      ),
    })
  ),
  skipped: optional(
    arrayOf(objectOf({ source: isDoujinSource, reason: isString }))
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

/** "nHentai stopped: 3 queries in a row failed; 4 artists left for the next search". */
export function describeLaneStop(
  source: DoujinSource,
  { reason, artistsLeft }: BetterEditionSearchLaneStop
): string {
  const left =
    artistsLeft > 0
      ? `; ${artistsLeft} ${artistsLeft === 1 ? "artist" : "artists"} left for the next search`
      : "";
  return `${name(source)} stopped: ${reason}${left}`;
}

/** "E-Hentai was skipped: no E-Hentai account is saved". */
export function describeLaneSkip({
  source,
  reason,
}: BetterEditionSearchSkip): string {
  return `${name(source)} was skipped: ${reason}`;
}

/** The summary as the Tasks page states it, one statement per entry. */
export function describeBetterEditionSearch(
  summary: BetterEditionSearchSummary
): string[] {
  const lines = summary.providers.map(
    ({ source, artistsSearched, artistsRecentlySearched }) =>
      `${name(source)}: ${artistsSearched} ${artistsSearched === 1 ? "artist" : "artists"} searched${artistsRecentlySearched ? `, ${artistsRecentlySearched} skipped as recently searched` : ""}`
  );
  lines.push(...(summary.skipped ?? []).map(describeLaneSkip));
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
  for (const { source, failed = 0 } of summary.providers)
    if (failed > 0)
      lines.push(
        `${name(source)}: ${failed} ${failed === 1 ? "query failed and is" : "queries failed and are"} left for the next search`
      );
  for (const { source, stopped } of summary.providers)
    if (stopped) lines.push(describeLaneStop(source, stopped));
  return lines;
}
