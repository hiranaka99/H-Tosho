import {
  type DoujinSource,
  type UnifiedSearchDetails,
  type UnifiedSearchPage,
  type UnifiedSearchStreamEvent,
  isUnifiedSearchPage,
  isUnifiedSearchStreamEvent,
} from "../../../../server/src/contracts/doujin";
import type {
  DoujinSort,
  DoujinSortOption,
  UnifiedSort,
} from "../../../../server/src/contracts/doujinProviders/index";
import { parseJson } from "../../../../server/src/contracts/guards";
import {
  ApiError,
  apiError,
  apiFetch,
  checkedReply,
  type RequestSignalOption,
  request,
  requestGet,
} from "./core";
import {
  isDoujinSearchPage,
  isDoujinGallery,
  isDoujinProviderList,
  isDoujinSearchResultList,
  isDoujinSuggestionList,
} from "./responses/doujin";

export type {
  DoujinSource,
  EhentaiSite,
  PublicDoujinSearchResult,
  GalleryVariant,
  ProviderSearchStatus,
  ProviderLaneStatus,
  UnifiedSearchDetails,
  UnifiedSearchEntry,
  UnifiedSearchPage,
  UnifiedSearchProgress,
} from "../../../../server/src/contracts/doujin";

// DoujinSort is the result ordering for a source search; each descriptor lists
// the ones it offers (DoujinSortOption). UnifiedSort is the All sources menu.
export type {
  DoujinSort,
  DoujinSortOption,
  UnifiedSort,
} from "../../../../server/src/contracts/doujinProviders/index";

export interface DoujinProvider {
  id: DoujinSource;
  name: string;
  color: string;
  /** The descriptor's sorts, with labels (the UI reads the descriptor). */
  sorts?: readonly DoujinSortOption[];
  /** Paging model: offset (hitomi/nhentai) or opaque cursor (E-Hentai). */
  paging?: "offset" | "cursor";
  /** E-Hentai only: the family site of the saved account. */
  site?: "e-hentai" | "exhentai";
  /** E-Hentai only: site-specific display name (E-Hentai vs ExHentai). */
  displayName?: string;
}

export interface DoujinSearchResult {
  source: DoujinSource;
  galleryId: string;
  title: string;
  titleAlt?: string;
  groups?: string[];
  coverUrl?: string | null;
  tags: string[];
  artists: string[];
  language?: string | null;
  pageCount?: number | null;
  /** When the gallery was uploaded/published (ISO 8601 date string). */
  uploadedAt?: string | null;
  /** Canonical gallery URL; frozen as the download origin at enqueue time. */
  url?: string;
  /** Shown before its artists and tags are known; they follow. */
  detailsPending?: boolean;
}

export interface DoujinSuggestion {
  source: DoujinSource;
  type: string;
  name: string;
  count?: number;
  filter?: string;
  url?: string;
}

export interface DoujinGallery {
  source: DoujinSource;
  galleryId: string;
  title: string;
  coverUrl?: string | null;
  language?: string | null;
  series?: string | null;
  artists: string[];
  tags: string[];
  /** Search namespace per tag (parallel to `tags`; null = plain keyword). */
  tagNamespaces?: (string | null)[];
  /** Group/circle names. */
  groups?: string[];
  /** Character names from the gallery. */
  characters?: string[];
  /** All parody/series values the gallery is a fan work of. */
  parodies?: string[];
  /** Original-language title when the source exposes one. */
  titleAlt?: string;
  /** Legacy genres slot (Hitomi historically mapped characters here). */
  genres?: string[];
  pageCount: number;
  /** Ordered same-origin URLs for browsing the gallery before downloading. */
  previewPages: string[];
  /** Optional lower-quality or alternate rendition for each preview page. */
  previewFallbacks?: (string | null)[];
  url?: string;
  /** When the gallery was uploaded/published (ISO 8601 date string). */
  uploadedAt?: string | null;
}

const UNIFIED_SEARCH_PATH = "/doujin/search/unified";

/** What a streamed search reports before its page. */
export type UnifiedSearchEarlyEvent = Extract<
  UnifiedSearchStreamEvent,
  { type: "progress" | "details" }
>;

/** Start a unified search with { query } or continue one with { cursor,
 *  retry? } (the server replays the last served cursor). Resolves with the
 *  complete page as soon as it is known; `onEvent` sees what comes before it.
 *  `details` then yields the artists and tags still missing from the page's
 *  cards, and ends once the server has none left to send. The server answers
 *  with a plain JSON page when there is nothing to stream. */
export async function unifiedSearch(
  body: {
    query?: string;
    cursor?: string;
    retry?: string;
    sort?: UnifiedSort;
  },
  onEvent: (event: UnifiedSearchEarlyEvent) => void,
  signal?: AbortSignal
): Promise<{
  page: UnifiedSearchPage;
  details: AsyncIterable<UnifiedSearchDetails>;
}> {
  const res = await apiFetch(UNIFIED_SEARCH_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  if (res.status === 401)
    window.dispatchEvent(new Event("htosho:unauthorized"));
  if (!res.ok) throw await apiError(res);
  const events =
    res.headers.get("content-type")?.includes("ndjson") && res.body
      ? streamEvents(res.body, res.status)
      : plainPage(await res.json(), res.status);
  for (;;) {
    const { done, value: event } = await events.next();
    if (done)
      throw new ApiError(
        "The search ended before every source answered. Try again.",
        {},
        502
      );
    if (event.type === "page")
      return { page: event.page, details: detailsIn(events) };
    if (event.type === "error")
      throw new ApiError(
        event.error,
        { error: event.error, ...(event.kind ? { kind: event.kind } : {}) },
        event.status
      );
    onEvent(event);
  }
}

async function* plainPage(
  body: unknown,
  status: number
): AsyncGenerator<UnifiedSearchStreamEvent, void> {
  yield {
    type: "page",
    page: checkedReply(UNIFIED_SEARCH_PATH, isUnifiedSearchPage, body, status),
  };
}

async function* streamEvents(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  status: number
): AsyncGenerator<UnifiedSearchStreamEvent, void> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffered += value ?? "";
    const lines = buffered.split("\n");
    buffered = done ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (!line.trim()) continue;
      yield checkedReply(
        UNIFIED_SEARCH_PATH,
        isUnifiedSearchStreamEvent,
        parseJson(line),
        status
      );
    }
    if (done) return;
  }
}

async function* detailsIn(
  events: AsyncGenerator<UnifiedSearchStreamEvent, void>
): AsyncGenerator<UnifiedSearchDetails, void> {
  for await (const event of events) if (event.type === "details") yield event;
}

export const doujinProviders = (options?: RequestSignalOption) =>
  requestGet(isDoujinProviderList, "/doujin/providers", options);

export const doujinSearch = (
  source: DoujinSource,
  query: string,
  sort?: DoujinSort
) =>
  request(isDoujinSearchResultList, "/doujin/search", {
    method: "POST",
    body: JSON.stringify({
      source,
      query,
      ...(sort && sort !== "default" ? { sort } : {}),
    }),
  });

export const doujinSearchPage = (
  source: DoujinSource,
  query: string,
  offset: number,
  limit: number,
  sort?: DoujinSort
) =>
  request(isDoujinSearchPage, "/doujin/search", {
    method: "POST",
    body: JSON.stringify({
      source,
      query,
      offset,
      limit,
      deferDetails: true,
      ...(sort && sort !== "default" ? { sort } : {}),
    }),
  }).then((result) =>
    Array.isArray(result) ? { items: result, total: result.length } : result
  );

/** The complete results behind `detailsPending` ones. */
export const doujinSearchDetails = (
  source: DoujinSource,
  galleryIds: readonly string[],
  signal?: AbortSignal
) =>
  request(isDoujinSearchResultList, "/doujin/search/details", {
    method: "POST",
    body: JSON.stringify({ source, galleryIds }),
    signal,
  });

export const doujinSuggestions = (
  source: DoujinSource | "unified",
  query: string,
  context?: string,
  signal?: AbortSignal
) =>
  request(isDoujinSuggestionList, "/doujin/suggestions", {
    method: "POST",
    body: JSON.stringify({
      source,
      query,
      ...(context !== undefined ? { context } : {}),
    }),
    signal,
  });

export const doujinGallery = (
  source: DoujinSource,
  idOrUrl: string,
  signal?: AbortSignal
) =>
  request(isDoujinGallery, "/doujin/gallery", {
    method: "POST",
    body: JSON.stringify({ source, idOrUrl }),
    signal,
  });
