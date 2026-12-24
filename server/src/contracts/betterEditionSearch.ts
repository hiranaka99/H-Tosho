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
  isBoolean,
  isNonNegativeInteger,
  isNumber,
  isOneOf,
  isPositiveId,
  isRecord,
  isString,
  isStringArray,
  nullable,
  objectOf,
  optional,
  type Guard,
} from "./guards.js";
import { isPageSize, pixels, type PageSize } from "./pageSize.js";

/**
 * An Owned Copy a gallery improves on, as the Better Edition check reports it;
 * `path` is its archive, when it has one.
 */
export interface OwnedCopyRef {
  title: string;
  path?: string;
  source: string;
  galleryId: string;
  /** How many pages it has, where H-Tosho knows. */
  pageCount?: number;
}

/**
 * What a find's match with an Owned Copy rests on besides its artist and
 * language: their covers match, their inside pages do, or only their titles.
 * `pages-different` is a title match whose inside pages were compared and look
 * different: another work, or the same one redrawn or recoloured.
 */
export const EDITION_MATCHES = [
  "cover",
  "pages",
  "pages-different",
  "title",
] as const;
export type EditionMatch = (typeof EDITION_MATCHES)[number];

/** How a find's card states what its match rests on. */
export const EDITION_MATCH_LABELS: Record<EditionMatch, string> = {
  cover: "Cover matches",
  pages: "Pages match",
  "pages-different": "Pages look different",
  title: "Title match only",
};

/**
 * An Owned Copy a stored find improves on, with the evidence for it. Evidence
 * is optional: a find stored before images were compared has none until a
 * search sees it again.
 */
export interface ImprovedCopy extends OwnedCopyRef {
  match?: EditionMatch;
  /** The typical size of its sampled pages, read when the find's own is known. */
  pageSize?: PageSize;
}

/** A stored find: a gallery that is a Better Edition of Owned Copies. */
export interface BetterEditionFind {
  source: DoujinSource;
  galleryId: string;
  title: string;
  artists: string[];
  language: string | null;
  pageCount: number | null;
  /** The typical size of its pages, where the Doujin Provider states page sizes. */
  pageSize?: PageSize;
  /** Raw inside the server; a route makes it public on the way out. */
  coverUrl: string | null;
  /** The gallery's own link on its Doujin Provider. */
  url: string | null;
  /** ISO 8601 time of the search that first found the gallery. */
  foundAt: string;
  /** The Owned Copies the gallery improves on, in the order the Better Edition check reported them. */
  ownedCopies: ImprovedCopy[];
}

/** What a find's card says about how it compares with an Owned Copy. */
export interface CopyComparison {
  /** The copy's value, then the find's: "1280×1810 → 2560×3620", "32 → 31 pages". */
  facts: string[];
  /** The same in words that say which side is which, for a screen reader. */
  spoken: string;
  /** What the user would lose with the find. */
  notes: string[];
}

/**
 * Compare a find's page size and page count with those of an Owned Copy. Each
 * is compared only when both sides are known; null when neither can be. The
 * notes inform, and never hide a find or block its download.
 */
export function compareWithCopy(
  find: Pick<BetterEditionFind, "pageCount" | "pageSize">,
  copy: Pick<ImprovedCopy, "pageCount" | "pageSize">
): CopyComparison | null {
  const facts: string[] = [];
  const spoken: string[] = [];
  const notes: string[] = [];
  if (find.pageSize && copy.pageSize) {
    const [ours, theirs] = [copy.pageSize, find.pageSize];
    facts.push(
      `${ours.width}×${ours.height} → ${theirs.width}×${theirs.height}`
    );
    spoken.push(
      `Page size: ${ours.width} by ${ours.height} in your copy, ${theirs.width} by ${theirs.height} in this gallery.`
    );
    // Below 70% of the copy's pixels, in whole numbers.
    if (pixels(theirs) * 10 < pixels(ours) * 7) notes.push("Lower resolution");
  }
  if (find.pageCount && copy.pageCount) {
    facts.push(
      `${copy.pageCount} → ${countOf(find.pageCount, "page", "pages")}`
    );
    spoken.push(
      `Pages: ${copy.pageCount} in your copy, ${find.pageCount} in this gallery.`
    );
    if (copy.pageCount - find.pageCount > 2) notes.push("Fewer pages");
  }
  return facts.length ? { facts, spoken: spoken.join(" "), notes } : null;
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

const isEditionMatch: Guard<EditionMatch> = (value): value is EditionMatch =>
  isOneOf(EDITION_MATCHES, value);

export const isImprovedCopies: Guard<ImprovedCopy[]> = arrayOf(
  objectOf({
    title: isString,
    source: isString,
    galleryId: isString,
    path: optional(isString),
    match: optional(isEditionMatch),
    pageCount: optional(isNumber),
    pageSize: optional(isPageSize),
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
      pageSize: optional(isPageSize),
      coverUrl: nullable(isString),
      url: nullable(isString),
      foundAt: isString,
      ownedCopies: isImprovedCopies,
    })
  ),
  total: isNonNegativeInteger,
});

/** How many finds one page of the list holds unless the request says, and at most. */
export const BETTER_EDITION_FINDS_PAGE_DEFAULT = 25;
export const BETTER_EDITION_FINDS_PAGE_LIMIT = 100;

/** How many finds one dismiss or restore request may name. */
export const BETTER_EDITION_FINDS_BATCH_LIMIT = 100;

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

/**
 * Why a lane sends no query at all in a search, in plain words that complete
 * "Skipped: …" and "<Doujin Provider> was skipped: …". Every reason a search
 * gives is one of these.
 */
export const LANE_SKIP_REASONS = {
  noAccount: "no E-Hentai account is saved",
  noCopies: "there are no copies to search for",
  recentlySearched: `every artist was searched in the last ${BETTER_EDITION_MEMORY_DAYS} days`,
} as const;

/**
 * Why a lane stopped before it had sent all its queries, in plain words that
 * complete "<Doujin Provider> stopped: …" and "Stopped at …: …". Every reason
 * a search gives is one of these.
 */
export const LANE_STOP_REASONS = {
  quota: "its quota for this account is exhausted",
  banned: "it has temporarily banned this IP address",
  rateLimited: "it reported too many requests",
  denied: "it refused the saved account",
  failedInARow: `${BETTER_EDITION_FAILURES_TO_STOP} queries in a row failed`,
} as const;

/** A lane that stopped before it had sent all its queries. */
export interface BetterEditionSearchLaneStop {
  /** Why: one of `LANE_STOP_REASONS`. */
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
  /** Why: one of `LANE_SKIP_REASONS`. */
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
  /**
   * Set when the image decoder could not be loaded, so every match rests on
   * metadata alone. Not a key the Tasks page reads as Needs attention.
   */
  imagesNotCompared?: boolean;
  /**
   * Galleries that could not be compared with every Owned Copy because images
   * failed, each counted once. Left out when there are none, as in summaries
   * from before they were counted. Not a key the Tasks page reads as Needs
   * attention.
   */
  galleriesNotCompared?: number;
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
  imagesNotCompared: optional(isBoolean),
  galleriesNotCompared: optional(isNonNegativeInteger),
  newFinds: isNonNegativeInteger,
  missingMetadata: isNonNegativeInteger,
});

/** A Task's recorded result as a Better Edition Search summary, or null when it is not one. */
export function readBetterEditionSearchSummary(
  result: unknown
): BetterEditionSearchSummary | null {
  return isSummary(result) ? result : null;
}

/** A count with its noun: "1 artist", "3 artists". */
export const countOf = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** "1 new find", "3 new finds" or "No new finds". */
export function newFindsLabel(newFinds: number): string {
  return newFinds === 0
    ? "No new finds"
    : countOf(newFinds, "new find", "new finds");
}

const name = (source: DoujinSource) => doujinProviderDescriptors[source].name;

/** "nHentai stopped: 3 queries in a row failed; 4 artists left for the next search". */
export function describeLaneStop(
  source: DoujinSource,
  { reason, artistsLeft }: BetterEditionSearchLaneStop
): string {
  const left =
    artistsLeft > 0
      ? `; ${countOf(artistsLeft, "artist", "artists")} left for the next search`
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

/** "Hitomi.la: 3 artists searched, 2 skipped as recently searched". */
export function describeArtistsSearched({
  source,
  artistsSearched,
  artistsRecentlySearched,
}: Pick<
  BetterEditionSearchProviderSummary,
  "source" | "artistsSearched" | "artistsRecentlySearched"
>): string {
  const skipped = artistsRecentlySearched
    ? `, ${artistsRecentlySearched} skipped as recently searched`
    : "";
  return `${name(source)}: ${countOf(artistsSearched, "artist", "artists")} searched${skipped}`;
}

/** "nHentai has more than 100 results for Artist A, Artist B; only the first 100 were read". */
export function describeLimitReached(
  source: DoujinSource,
  artists: readonly string[]
): string {
  return `${name(source)} has more than ${BETTER_EDITION_RESULT_LIMIT} results for ${artists.join(", ")}; only the first ${BETTER_EDITION_RESULT_LIMIT} were read`;
}

/** How a search says that it could not compare images. */
export const IMAGES_NOT_COMPARED =
  "Covers and pages were not compared, because H-Tosho could not load its image decoder";

/** "nHentai sent no images for Artist A (english), so the next search tries again". */
export function describeImagesUnavailable(
  source: DoujinSource,
  artist: string,
  language: string
): string {
  return `${name(source)} sent no images for ${artist} (${language}), so the next search tries again`;
}

/** "nHentai limited image requests for Artist A (english), so the next search tries again". */
export function describeImagesRefused(
  source: DoujinSource,
  artist: string,
  language: string
): string {
  return `${name(source)} limited image requests for ${artist} (${language}), so the next search tries again`;
}

/** The summary as the Tasks page states it, one statement per entry. */
export function describeBetterEditionSearch(
  summary: BetterEditionSearchSummary
): string[] {
  const lines = summary.providers.map(describeArtistsSearched);
  lines.push(...(summary.skipped ?? []).map(describeLaneSkip));
  if (summary.imagesNotCompared) lines.push(IMAGES_NOT_COMPARED);
  lines.push(newFindsLabel(summary.newFinds));
  if (summary.galleriesNotCompared)
    lines.push(
      `${countOf(summary.galleriesNotCompared, "gallery", "galleries")} could not be fully compared, because images could not be fetched or read`
    );
  if (summary.missingMetadata > 0)
    lines.push(
      `${countOf(summary.missingMetadata, "copy", "copies")} not searched for lack of title or artist metadata`
    );
  for (const { source, limitReached } of summary.providers)
    if (limitReached.length)
      lines.push(describeLimitReached(source, limitReached));
  for (const { source, failed = 0 } of summary.providers)
    if (failed > 0)
      lines.push(
        `${name(source)}: ${countOf(failed, "query failed and is", "queries failed and are")} left for the next search`
      );
  for (const { source, stopped } of summary.providers)
    if (stopped) lines.push(describeLaneStop(source, stopped));
  return lines;
}
