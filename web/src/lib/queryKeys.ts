/**
 * The query keys a Settle can make stale, defined once.
 *
 * The Settle tracker refreshes data by these keys, so every query and every
 * refresh of the same data must build its key here: a key spelled out by hand
 * elsewhere silently stops being refreshed when a Task or download settles.
 * Called without an argument, a scoped key is the prefix that matches every
 * scope (React Query matches keys by prefix).
 */
import type { UnifiedSort } from "../../../server/src/contracts/doujinProviders/index";
import type { FollowingFeedOptions } from "../../../server/src/contracts/following";

/** What narrows the Following feed, short of the page. */
export type FollowingFeedFilters = Required<
  Pick<FollowingFeedOptions, "view">
> &
  Omit<FollowingFeedOptions, "view" | "offset" | "limit">;

export const QUERY_STALE_TIME = {
  /** Short cache window matching the QueryClient default (30s) for prefetched/shared views. */
  SHORT: 30_000,
  /** Polled sidebar indicators (~55s window aligns with 60s background polls). */
  SIDEBAR_POLL: 55_000,
  /** Configuration and Settle/mutation-managed queries (5 minutes). */
  CONFIG: 5 * 60_000,
  /** Doujin Provider reads (search pages, gallery details, autocomplete), so
   * backspaces, refocuses and revisits never re-scrape the source (5 minutes). */
  DOUJIN_PROVIDER: 5 * 60_000,
} as const;

export const queryKeys = {
  /** The saved Kavita connection and its last test. */
  kavitaStatus: () => ["kavita-status"] as const,
  /** App settings (poll/refresh/watch intervals, notifications, preferences). */
  settings: () => ["settings"] as const,
  /** Downloader configuration (directory, format, concurrency). */
  downloaderSettings: () => ["downloader-settings"] as const,
  /** Kavita-to-host library path mappings. */
  libraryPathMappings: () => ["library-path-mappings"] as const,
  /** Latest GitHub release check status. */
  appUpdateStatus: () => ["app-update-status"] as const,
  /** Metadata Providers with their switches and credentials. */
  providers: () => ["providers"] as const,
  ehentaiAccount: () => ["ehentai-account"] as const,
  /** The folders Kavita libraries store archives in. */
  cbzRoots: () => ["cbz-roots"] as const,
  /** The Task list (`GET /jobs`), polled by the Settle tracker. */
  jobs: () => ["jobs"] as const,
  job: (id?: number | null) => scoped("job", id),
  taskUndo: (id: number, after: number) => ["task-undo", id, after] as const,
  libraries: () => ["libraries"] as const,
  /** A library's series shelf, or the needs-review shelf. */
  librarySeries: (scope?: number | "review" | null) =>
    scoped("library-series", scope),
  libraryOverride: (libraryId?: number | null) =>
    scoped("library-override", libraryId),
  /** The count of low-confidence matches shown beside Libraries. */
  lowConfidence: () => ["low-confidence"] as const,
  series: (id?: number | null) => scoped("series", id),
  fieldPolicy: (seriesId?: number | null) => scoped("field-policy", seriesId),
  /** The series archive listing, with any variants under the same prefix. */
  cbzSeriesFiles: (seriesId?: number | null) =>
    scoped("cbz-series-files", seriesId),
  /** Lightweight series listing with the first archive's pages. */
  cbzSeriesPreview: (seriesId: number) =>
    [...queryKeys.cbzSeriesFiles(seriesId), "preview"] as const,
  /** The editable ComicInfo.xml document in an archive. */
  cbzComicInfo: (file?: string | null) => scoped("cbz-comicinfo", file),
  /** Folder listing when browsing CBZ roots. */
  cbzBrowse: (dir: string | null) => ["cbz-browse", dir] as const,
  /** Page image listing for an archive preview. */
  cbzImages: (file: string | null) => ["cbz-images", file] as const,
  /** Merge protection preview queries (call with no args as an invalidation prefix). */
  mergeProtection: (...scope: unknown[]) =>
    ["merge-protection", ...scope] as const,
  identify: (seriesId?: number | null) => scoped("identify", seriesId),
  /** Series-scoped candidate preview metadata. */
  identifyPreview: (
    seriesId?: number | null,
    providerId?: string,
    providerSeriesId?: string
  ) => scoped("identify-preview", seriesId, providerId, providerSeriesId),
  /** Provider covers H-Tosho last pushed for a series. */
  appliedCover: (seriesId?: number | null) => scoped("applied-cover", seriesId),
  /** Kavita volumes and previously applied volume covers for a candidate. */
  volumeCovers: (
    seriesId?: number | null,
    providerId?: string,
    providerSeriesId?: string
  ) => scoped("volume-covers", seriesId, providerId, providerSeriesId),
  metadataHistory: (seriesId?: number | null, cursor?: number) =>
    scoped("metadata-history", seriesId, cursor),
  /** Single Metadata History operation detail. */
  metadataHistoryDetail: (
    seriesId?: number | null,
    operationId?: string | null
  ) => scoped("metadata-history-detail", seriesId, operationId),
  homeMatches: () => ["home-matches"] as const,
  homeUpdates: () => ["home-updates"] as const,
  homeActivity: () => ["home-activity"] as const,
  /** Active download queue, kept live by SSE events. */
  downloads: () => ["downloads"] as const,
  downloadsCompleted: () => ["downloads-completed"] as const,
  downloadsHistory: () => ["downloads-history"] as const,
  /** Kavita import state for one completed download. */
  downloadsLibrary: (id?: number) => scoped("downloads-library", id),
  /** Local .cbz files on disk for a gallery being merged into a series. */
  galleryFiles: (
    source: string,
    galleryId: string,
    title: string,
    outputPath: string | null
  ) => ["gallery-files", source, galleryId, title, outputPath] as const,
  /** Daily recommendation picks. */
  recommendations: () => ["recommendations"] as const,
  recommendationSettings: () => ["recommendation-settings"] as const,
  recommendationFeedback: () => ["recommendation-feedback"] as const,
  recommendationLibraryArchives: (
    source: string,
    galleryId: string,
    query: string
  ) => ["recommendation-library-archives", source, galleryId, query] as const,
  /** Provider artist search and works browser. */
  providerArtists: (provider: string, query: string, page: number) =>
    ["provider-artists", provider, query, page] as const,
  artistWorks: (provider: string, artistId: string | null, page: number) =>
    ["artist-works", provider, artistId, page] as const,
  /** Every watch listing; invalidate this to refresh both of them. */
  watchedSearches: () => ["watched-searches"] as const,
  /** Watches without their latest finds: for screens that never show those finds. */
  watchedSearchSummaries: () => ["watched-searches", "summaries"] as const,
  /** Watches with their latest finds, for the Watches view. */
  watchedSearchesWithResults: () =>
    ["watched-searches", "with-results"] as const,
  /** Suggested Follows: artists the user collects but does not follow. */
  suggestedFollows: () => ["suggested-follows"] as const,
  /** Galleries found by watched searches, in one of its views. */
  watchedGalleryFeed: (...scope: unknown[]) =>
    ["watched-gallery-feed", ...scope] as const,
  /**
   * The Following tab's feed pages: one page under its filters, or (without
   * filters) every cached or prefetched page, for patching them all at once.
   * `followingFeedPage` reads a page's filters back from its key.
   */
  followingFeed: (filters?: FollowingFeedFilters, page?: number) =>
    filters === undefined
      ? (["watched-gallery-feed", "following"] as const)
      : (["watched-gallery-feed", "following", filters, page] as const),
  /** What a Better Edition Search stored: its finds, in any view, and their count. */
  betterEditions: (...scope: unknown[]) =>
    ["better-editions", ...scope] as const,
  /** The Kavita libraries ticked for a Better Edition Search. No Task changes them. */
  betterEditionLibraries: () => ["better-edition-libraries"] as const,
  /** One page of a single-source gallery search. No Task changes them. */
  doujinSearchPage: <const Source extends string>(
    source: Source,
    searchKey: string | null,
    sort: string | undefined,
    page: number
  ) => ["doujin-search", source, searchKey, sort, page] as const,
  /** Artists and tags of results that were shown without them. No Task
   *  changes them. */
  doujinSearchDetails: <const Source extends string>(
    source: Source,
    galleryIds: readonly string[]
  ) => ["doujin-search-details", source, galleryIds] as const,
  /** Gallery search autocomplete for one term. No Task changes them. */
  doujinSuggestions: <const Source extends string>(
    source: Source,
    lookup: string,
    context: string | null
  ) => ["doujin-suggestions", source, lookup, context] as const,
  /** One Doujin Provider gallery's details (Gallery Detail). No Task changes them. */
  doujinGallery: <const Source extends string>(
    source: Source,
    galleryId: string
  ) => ["doujin-gallery", source, galleryId] as const,
  /** A finished All sources page 1 for one query and sort, kept so Back
   *  restores it. No Task changes them. */
  unifiedSearchSnapshot: (query: string, sort: UnifiedSort) =>
    ["unified-search-snapshot", query, sort] as const,
};

/**
 * The filters and page number in a key built by `queryKeys.followingFeed`, or
 * undefined for any other key (Home's inbox, the Inbox count, All finds).
 */
export function followingFeedPage(
  key: readonly unknown[]
): { filters: FollowingFeedFilters; page: number } | undefined {
  const [root, scope, filters, page] = key;
  return root === "watched-gallery-feed" &&
    scope === "following" &&
    isFeedFilters(filters) &&
    typeof page === "number"
    ? { filters, page }
    : undefined;
}

function isFeedFilters(value: unknown): value is FollowingFeedFilters {
  return (
    typeof value === "object" &&
    value !== null &&
    "view" in value &&
    (value.view === "inbox" || value.view === "history")
  );
}

/**
 * `root` and its scopes up to the first undefined one, so leaving scopes out
 * gives the prefix that matches them all. Null is a scope like any other.
 */
function scoped(
  root: string,
  ...scopes: readonly (string | number | null | undefined)[]
): readonly [string, ...(string | number | null)[]] {
  const key: [string, ...(string | number | null)[]] = [root];
  for (const scope of scopes) {
    if (scope === undefined) break;
    key.push(scope);
  }
  return key;
}

/** How many Following finds Home lists. */
export const HOME_FEED_LIMIT = 4;
