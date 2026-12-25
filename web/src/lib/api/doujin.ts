import type {
  DoujinSource,
  UnifiedSearchDetails,
  UnifiedSearchPage,
  UnifiedSearchStreamEvent,
} from "../../../../server/src/contracts/doujin";
import type {
  DoujinSort,
  UnifiedSort,
} from "../../../../server/src/contracts/doujinProviders/index";
import { isRecord, parseJson } from "../../../../server/src/contracts/guards";
import type {
  DoujinGallery,
  DoujinProvider,
  DoujinSearchPage,
  DoujinSearchResult,
  DoujinSuggestion,
} from "../../../../server/src/contracts/replies";
import {
  ApiError,
  asReply,
  apiError,
  apiFetch,
  type RequestSignalOption,
  request,
  requestGet,
} from "./core";

export type {
  DoujinSearchResult,
  DoujinSuggestion,
} from "../../../../server/src/contracts/replies";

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
      ? streamEvents(res.body)
      : plainPage(asReply<UnifiedSearchPage>(await res.json()));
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
  page: UnifiedSearchPage
): AsyncGenerator<UnifiedSearchStreamEvent, void> {
  yield { type: "page", page };
}

async function* streamEvents(
  body: ReadableStream<Uint8Array<ArrayBuffer>>
): AsyncGenerator<UnifiedSearchStreamEvent, void> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffered += value ?? "";
    const lines = buffered.split("\n");
    buffered = done ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      const event = parseJson(line);
      // A blank line, or the end of a connection that dropped partway.
      if (isRecord(event)) yield asReply<UnifiedSearchStreamEvent>(event);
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
  requestGet<DoujinProvider[]>("/doujin/providers", options);

export const doujinSearch = (
  source: DoujinSource,
  query: string,
  sort?: DoujinSort
) =>
  request<DoujinSearchResult[]>("/doujin/search", {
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
  request<DoujinSearchPage>("/doujin/search", {
    method: "POST",
    body: JSON.stringify({
      source,
      query,
      offset,
      limit,
      deferDetails: true,
      ...(sort && sort !== "default" ? { sort } : {}),
    }),
  });

/** The complete results behind `detailsPending` ones. */
export const doujinSearchDetails = (
  source: DoujinSource,
  galleryIds: readonly string[],
  signal?: AbortSignal
) =>
  request<DoujinSearchResult[]>("/doujin/search/details", {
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
  request<DoujinSuggestion[]>("/doujin/suggestions", {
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
  request<DoujinGallery>("/doujin/gallery", {
    method: "POST",
    body: JSON.stringify({ source, idOrUrl }),
    signal,
  });
