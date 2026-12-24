/**
 * Unified doujinshi model for the downloader module. All providers normalize
 * their raw API/HTML responses into `DoujinGallery` and `DoujinPage` objects;
 * the queue engine only ever consumes these shapes. The registered source set
 * lives in `../contracts/doujin.js`.
 */

import type {
  DoujinSource,
  EhentaiSite,
  SearchChunk,
  SearchCursor,
} from "../contracts/doujin.js";
import type {
  DoujinProviderDescriptor,
  DoujinSort,
} from "../contracts/doujinProviders/index.js";
import type { PageSize } from "../contracts/pageSize.js";

/**
 * Optional result ordering for a source search. nHentai mirrors nhentai.net's
 * `sort=popular[-week|-today|-month]`; Hitomi mirrors hitomi.la's
 * `orderby:popular orderbykey:<period>`, resolved server-side against the
 * popularity index and never appended to the user's query text. Each Doujin
 * Provider's descriptor lists the sorts it offers; adapters ignore others.
 */
export type { DoujinSort };

/**
 * Runtime facts advertised to the UI that are not descriptor facts: `paging`
 * says which HTTP paging shape the source's search route supports. Sorts live
 * on the descriptor.
 */
export interface DoujinProviderMeta {
  paging: "offset" | "cursor";
}

/** A tag/artist/group autocomplete suggestion (as shown by the source's own search box). */
export interface DoujinSuggestion {
  source: DoujinSource;
  /** Tag category, e.g. artist, group, character, series, tag, language… */
  type: string;
  name: string;
  /** Gallery count for this tag (when the source exposes it). */
  count?: number;
  /** Query fragment that filters to this tag on the source, e.g. `artist:konboi`. */
  filter?: string;
  url?: string;
}

/** How a caller with a deadline (unified autocomplete) asks for suggestions. */
export interface DoujinSuggestOptions {
  /**
   * Longest the caller can wait (ms) for this Doujin Provider's rate-limit
   * slot. When the throttle wait would be longer, the provider rejects with
   * `SuggestionsSkipped` straight away without taking the slot; cached answers
   * and lookups already in flight are still used. Omitted: wait as long as the
   * provider normally would.
   */
  waitBudgetMs?: number;
}

/**
 * A Doujin Provider skipped a suggestion lookup it could not start within the
 * caller's `waitBudgetMs`. Unlike `[]`, it says nothing about the query.
 */
export class SuggestionsSkipped extends Error {
  constructor() {
    super(
      "Suggestion lookup skipped: no rate-limit slot within the wait budget."
    );
    this.name = "SuggestionsSkipped";
  }
}

/**
 * The one "can this lookup start within the caller's wait budget?" check:
 * throws `SuggestionsSkipped` when `estimatedWaitMs` (the provider's own
 * throttle estimate) exceeds `waitBudgetMs`. No budget: never skips.
 */
export function ensureStartsWithinBudget(
  waitBudgetMs: number | undefined,
  estimatedWaitMs: () => number
): void {
  if (waitBudgetMs !== undefined && estimatedWaitMs() > waitBudgetMs)
    throw new SuggestionsSkipped();
}

export interface DoujinSearchResult {
  source: DoujinSource;
  galleryId: string;
  /** E-Hentai family only: the actual site this result was found on.
   *  Frozen into the queue row at enqueue time. */
  site?: EhentaiSite;
  title: string;
  /** Original-language title when the source exposes one. */
  titleAlt?: string;
  coverUrl?: string;
  language?: string;
  tags: string[];
  /** Search namespace parallel to `tags` when exposed by the provider (e.g. Hitomi `female`/`male`). */
  tagNamespaces?: (string | undefined)[];
  artists: string[];
  /** Parody/series names when exposed by the provider during search hydration. */
  parodies?: string[];
  /** Circle/group names when exposed by the provider during search hydration. */
  groups?: string[];
  /** Character names when exposed by the provider during search hydration. */
  characters?: string[];
  pageCount?: number;
  /** The typical size of its pages (`typicalPageSize()`), when the search states page sizes. */
  pageSize?: PageSize;
  /** Original gallery URL (for user reference). */
  url?: string;
  /** When the gallery was uploaded/published, as an ISO 8601 date string. */
  uploadedAt?: string;
  /** Every title, tag and name a phrase can be in, uncut (see
   *  `DoujinSearchPageOptions.searchText`). */
  searchText?: string[];
  /** The artists and tags are still to come from `searchDetails`
   *  (see `DoujinSearchPageOptions.deferMetadata`). */
  detailsPending?: boolean;
}

export type DoujinGalleryMetadata = DoujinSearchResult;

/** A Doujin Provider is refusing requests for a gallery's images or details because it had too many. */
export class ImagesRefusedError extends Error {}

/** A Doujin Provider answered that it has no such gallery or images, which asking again won't change. */
export class ImagesGoneError extends Error {}

/** How a Doujin Provider that limits image requests is kept within that limit. */
export interface ImageLimit {
  /** Resolves once an image may be asked for; rejects with `ImagesRefusedError` while the last refusal is recent. */
  turn(signal?: AbortSignal): Promise<void>;
  /** Tell that it refused an image. */
  refused(): void;
}

/** A small rendition of a gallery's page (`DoujinProvider.getSmallPages`). */
export interface SmallPage {
  url: string;
  /** The size of the page itself, not of the rendition, where the source states it. */
  pageSize?: PageSize;
}

/** Full gallery metadata + image list resolved by a provider fetcher. */
export interface DoujinGallery extends DoujinGalleryMetadata {
  /** Ordered list of full-resolution (or best available) image URLs. */
  pages: string[];
  /**
   * Optional per-page fallback URLs (same length as `pages`). When a primary
   * page URL fails to download, the engine tries the corresponding fallback.
   */
  pageFallbacks?: (string | null)[];
  series?: string;
  groups?: string[];
  /** Scanlation group credited by the source, when exposed. */
  scanlator?: string;
  /** Optional parody/series the gallery is a fan work of (all values, not just the primary). */
  parodies?: string[];
  /**
   * Search namespace for each entry in `tags` (parallel array, same order and
   * length). Hitomi tags carry a `female`/`male` area; nHentai tags carry their
   * tag type (`tag`, `artist`, ...). Undefined where the tag is searched as a
   * plain keyword. Serialized over JSON as null in those slots.
   */
  tagNamespaces?: (string | undefined)[];
  /** Optional ComicInfo.xsd `Tags`/`Genres` already split. */
  genres?: string[];
  /** Providers with mixed catalogs classify the gallery at download time. */
  isAdult?: boolean;
  /** Optional Manga (Doujin) rating value (0-10). */
  rating?: number;
  /**
   * Extra HTTP headers the engine must send when fetching `pages`/`pageFallbacks`.
   * Some CDNs (e.g. Hitomi) reject requests that lack a matching Referer.
   */
  requestHeaders?: Record<string, string>;
  /**
   * Optional live URL resolver. When present, the engine calls this to rebuild a
   * page's primary + fallback URLs against the provider's *current* routing/CDN
   * state immediately before fetching (and again after a failure, with
   * `forceRefresh`), so long downloads survive CDN base-path rotation that would
   * otherwise 404 stale pre-built URLs. Returns null if the index is unknown.
   */
  resolvePageUrl?: (
    index: number,
    opts?: { forceRefresh?: boolean; signal?: AbortSignal }
  ) => Promise<{
    url: string;
    fallback?: string | null;
    fallbacks?: string[];
  } | null>;
  /**
   * Optional provider-managed page transfer. Used by sources that enforce their
   * own security/pacing/validation transport (e.g. E-Hentai DNS-pinned H@H
   * transfers with per-lane pacing and magic-byte image validation).
   * Writes the verified image atomically to `destPath` and returns byte count
   * plus the detected file extension (without leading dot).
   */
  downloadPage?: (
    index: number,
    destPath: string,
    opts: {
      forceRefresh?: boolean;
      signal?: AbortSignal;
      onAttemptStart?: () => void;
      onProgress?: (receivedBytes: number, totalBytes: number | null) => void;
    }
  ) => Promise<{ bytes: number; ext: string }>;
  /**
   * When true, a resolver failure (thrown error, or a null for a known index)
   * is a hard page failure instead of falling back to the static URL. Required
   * for providers whose static `pages` entries are not directly downloadable
   * (E-Hentai `/s/` viewer pages are HTML, not images) — a fallback there would
   * publish an HTML document as an image.
   */
  strictPageResolver?: boolean;
}

export interface DownloadEnqueueResult {
  id: number;
  status: string;
}

/**
 * Optional search modifiers. Like `sort`, providers ignore values they do not
 * support.
 */
export interface DoujinSearchOptions {
  /**
   * Language name in the provider's own vocabulary (e.g. hitomi `japanese`,
   * E-Hentai `Japanese` — case-insensitive). Providers without a language
   * filter ignore it; the unified aggregator checks provider capability
   * before relying on it.
   */
  language?: string;
  /** Gallery types to omit from the results (provider-specific type names, e.g. hitomi's `artistcg`). */
  excludeTypes?: string[];
  /**
   * Number of leading results to skip before collecting up to `limit` — a
   * seeded window into a static ranking so repeated rolls sample different
   * slices instead of the same top N. Providers that cannot skip ignore it.
   */
  skip?: number;
  /** Wrap `skip` within available results so small artist/tag pools never return empty. */
  wrapSkip?: boolean;
  /** Numeric provider gallery IDs to drop before hydrating individual gallery metadata. */
  excludeIds?: Set<number>;
  /** Automatic recommendations never override configured bans. */
  strictExclusions?: boolean;
}

/** Modifiers of a paged search. */
export interface DoujinSearchPageOptions {
  exactTotal?: boolean;
  signal?: AbortSignal;
  /**
   * Fail the search when the Doujin Provider could not be asked for a
   * result's metadata (its artists, tags and language). Without it, such a
   * result is returned with what the listing gave, or left out, so a search
   * someone is looking at keeps its results through an outage. A caller that
   * records a query as having covered its results sets it.
   */
  requireMetadata?: boolean;
  /**
   * Give each result its `searchText`, for a caller that checks phrases
   * itself. A Doujin Provider whose results already carry all of it ignores
   * this.
   */
  searchText?: boolean;
  /**
   * Return results without waiting for metadata that needs another request.
   * Such a result is marked `detailsPending` and has no artists or tags until
   * the caller asks `searchDetails` for it. Doujin Providers without
   * `searchDetails` ignore it.
   */
  deferMetadata?: boolean;
}

/** How a caller with a deadline asks for upload date estimates. */
export interface DoujinDateEstimateOptions {
  signal?: AbortSignal;
  /** Longest the caller can wait (ms). A Doujin Provider that could not send
   *  its lookups in time gives no estimate and sends none. */
  waitBudgetMs?: number;
}

/**
 * The provider contract each doujin source implements. Analogous to the
 * metadata `MetadataProvider`, but focused on gallery fetch + image list
 * resolution rather than series metadata.
 */
/** An adapter's identity (id, display name, colour), taken from its descriptor. */
export function descriptorIdentity({
  id,
  name,
  color,
}: DoujinProviderDescriptor): Pick<DoujinProvider, "id" | "name" | "color"> {
  return { id, name, color };
}

export interface DoujinProvider {
  id: DoujinSource;
  name: string;
  color: string;
  /** Verified capabilities advertised to the UI and the unified aggregator. */
  meta: DoujinProviderMeta;
  /** Lookup by gallery id or URL string. */
  getGallery(idOrUrl: string): Promise<DoujinGallery>;
  /** Optional lookup for duplicate checks without resolving the image list. */
  getGalleryMetadata?(idOrUrl: string): Promise<DoujinGalleryMetadata>;
  /** Keyword/tag/artist search. `sort` is only honored by providers that support it. */
  search(
    query: string,
    limit?: number,
    sort?: DoujinSort,
    opts?: DoujinSearchOptions
  ): Promise<DoujinSearchResult[]>;
  /**
   * Bounded cursor search: up to `limit` items plus an opaque continuation
   * cursor the server issued. The cursor is bound server-side to the query,
   * options, sort, and (for E-Hentai) account/site revisions; `cursor: null`
   * starts a new sequence. Implementations must never treat a missing cursor
   * as "fetch everything".
   */
  searchChunk?(
    query: string,
    cursor: SearchCursor | null,
    limit: number,
    sort?: DoujinSort,
    opts?: DoujinSearchOptions,
    signal?: AbortSignal
  ): Promise<SearchChunk<DoujinSearchResult>>;
  /**
   * The address of a small rendition of a cover this Doujin Provider listed,
   * for comparing covers without fetching full-size ones; null when it has
   * none. Without it, the listed cover is small already.
   */
  smallCoverUrl?(coverUrl: string): string | null;
  /**
   * The pages of a gallery as small renditions, in reading order, for comparing
   * them without fetching full-size ones. One request at most; rejects with
   * `ImagesRefusedError` when that is refused for asking too often, and with
   * `ImagesGoneError` when the gallery is gone or lists no pages. Left out by a
   * Doujin Provider that lists none, or whose pages cost the user something, as
   * E-Hentai's count against an image quota: it is then asked for no page.
   */
  getSmallPages?(galleryId: string, signal?: AbortSignal): Promise<SmallPage[]>;
  /**
   * Every tag of a gallery by name, however many it has, for finding one that
   * an earlier download left out. One request at most; rejects with
   * `ImagesGoneError` when the gallery is gone, and with anything else when
   * asking again later may work. Left out by a Doujin Provider whose downloads
   * aren't known to have lost any.
   */
  getGalleryTags?(galleryId: string, signal?: AbortSignal): Promise<string[]>;
  /** Left out by a Doujin Provider whose images can be asked for as fast as they arrive. */
  imageLimit?: ImageLimit;
  /** Optional full-count paging without hydrating the entire catalog match. */
  searchPage?(
    query: string,
    offset: number,
    limit: number,
    sort?: DoujinSort,
    opts?: DoujinSearchPageOptions
  ): Promise<{ items: DoujinSearchResult[]; total: number }>;
  /**
   * The queries that together find the galleries marked uncensored or
   * decensored of any of `artists`, in one language, for `searchPage()`; null
   * when that many artists don't fit one search. Left out by a Doujin Provider
   * that can't ask for one artist or another: it is asked about each apart
   * (`uncensoredArtistQuery()` in its descriptor).
   */
  uncensoredArtistsQueries?(
    artists: readonly string[],
    language: string
  ): string[] | null;
  /**
   * The complete results behind recent `detailsPending` ones. Galleries this
   * process no longer remembers are left out.
   */
  searchDetails?(
    galleryIds: readonly string[],
    signal?: AbortSignal
  ): Promise<DoujinSearchResult[]>;
  /**
   * Estimated upload times (ms) of galleries from one run of Newest results
   * the source gives no date for, by gallery ID; empty when they can't be
   * estimated. For ordering only: an estimate is never shown as the date.
   */
  estimateUploadTimes?(
    galleryIds: readonly string[],
    options?: DoujinDateEstimateOptions
  ): Promise<Map<string, number>>;
  /** Optional tag/artist autocomplete suggestions for a query prefix. */
  suggest?(
    query: string,
    limit?: number,
    context?: string,
    signal?: AbortSignal,
    options?: DoujinSuggestOptions
  ): Promise<DoujinSuggestion[]>;
  /** Recheck cached/history candidates against current provider exclusions. */
  filterRecommendations?(
    items: DoujinSearchResult[]
  ): Promise<DoujinSearchResult[]>;
  /**
   * Resolve a bare tag name to its canonical provider namespace and global
   * catalog count: the namespace with the most galleries, or `ns` when given.
   */
  resolveTagInfo?(
    name: string,
    ns?: string
  ): Promise<{ name: string; ns: string; count: number } | null>;
}
