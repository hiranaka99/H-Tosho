import {
  type DoujinSource,
  type UnifiedSearchPage,
  type UnifiedSearchProgress,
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

/** Start a unified search that reports each provider as it answers. Resolves
 *  with the complete first page; `onProgress` sees the partial cards first.
 *  The server may answer with a plain JSON page when nothing streamed. */
export async function unifiedSearchStream(
  query: string,
  sort: UnifiedSort,
  onProgress: (progress: UnifiedSearchProgress) => void,
  signal?: AbortSignal
): Promise<UnifiedSearchPage> {
  const res = await apiFetch(UNIFIED_SEARCH_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, sort, stream: true }),
    signal,
  });
  if (res.status === 401)
    window.dispatchEvent(new Event("htosho:unauthorized"));
  if (!res.ok) throw await apiError(res);
  if (!res.headers.get("content-type")?.includes("ndjson") || !res.body) {
    const body: unknown = await res.json();
    return checkedReply(
      UNIFIED_SEARCH_PATH,
      isUnifiedSearchPage,
      body,
      res.status
    );
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffered += value ?? "";
    const lines = buffered.split("\n");
    buffered = done ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = checkedReply(
        UNIFIED_SEARCH_PATH,
        isUnifiedSearchStreamEvent,
        parseJson(line),
        res.status
      );
      if (event.type === "progress") onProgress(event);
      else if (event.type === "page") return event.page;
      else
        throw new ApiError(
          event.error,
          { error: event.error, ...(event.kind ? { kind: event.kind } : {}) },
          event.status
        );
    }
    if (done)
      throw new ApiError(
        "The search ended before every source answered. Try again.",
        {},
        502
      );
  }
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
      ...(sort && sort !== "default" ? { sort } : {}),
    }),
  }).then((result) =>
    Array.isArray(result) ? { items: result, total: result.length } : result
  );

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

/** Unified search across all sources: start with { query }, continue with
 *  { cursor, retry? }. The server replays the last served cursor. */
export const unifiedSearch = (
  body: {
    query?: string;
    cursor?: string;
    retry?: string;
    sort?: UnifiedSort;
  },
  signal?: AbortSignal
) =>
  request(isUnifiedSearchPage, "/doujin/search/unified", {
    method: "POST",
    body: JSON.stringify(body),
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
