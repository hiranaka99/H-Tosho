import {
  queryOptions,
  skipToken,
  type QueryClient,
} from "@tanstack/react-query";
import { cbzSeriesFiles } from "./api/cbz";
import { libraryOverride, librarySeries } from "./api/libraries";
import { isConstrainedConnection } from "./chunkPreload";
import { QUERY_STALE_TIME, queryKeys } from "./queryKeys";

/**
 * How long a library list or shelf stays fresh. Kavita fan-outs are costly,
 * and nothing changes a shelf behind the app's back: mutations, Settles and
 * Kavita connection changes refresh or drop these queries explicitly.
 */
export const LIBRARY_STALE_TIME = QUERY_STALE_TIME.CONFIG;

/** How many covers of the next shelf page hovering Next warms: its first row. */
export const NEXT_PAGE_WARM_COVERS = 6;

/** The preview listing includes the first archive's pages. */
export function seriesPreviewQuery(seriesId: number) {
  return queryOptions({
    queryKey: queryKeys.cbzSeriesPreview(seriesId),
    queryFn: ({ signal }) =>
      cbzSeriesFiles(seriesId, {
        chapters: false,
        includeFirstImages: true,
        signal,
      }),
    staleTime: QUERY_STALE_TIME.SHORT,
  });
}

const libraryLoaders = { librarySeries, libraryOverride };

/**
 * One library's shelf, shared by Libraries, its tab prefetch, and the merge
 * picker. With no library picked yet, there is nothing to load.
 */
export function librarySeriesQuery(
  libraryId: number | null,
  load = libraryLoaders
) {
  return queryOptions({
    queryKey: queryKeys.librarySeries(libraryId),
    queryFn:
      libraryId === null
        ? skipToken
        : ({ signal }: { signal: AbortSignal }) =>
            load.librarySeries(libraryId, { signal }),
    staleTime: LIBRARY_STALE_TIME,
  });
}

/** One library's auto-match settings; saving them or clearing overrides refreshes them. */
export function libraryOverrideQuery(
  libraryId: number | null,
  load = libraryLoaders
) {
  return queryOptions({
    queryKey: queryKeys.libraryOverride(libraryId),
    queryFn:
      libraryId === null
        ? skipToken
        : ({ signal }: { signal: AbortSignal }) =>
            load.libraryOverride(libraryId, { signal }),
    staleTime: LIBRARY_STALE_TIME,
  });
}

/** Load a library's shelf and settings ahead of a switch; a no-op while both are fresh. */
export function prefetchLibrary(
  qc: QueryClient,
  libraryId: number,
  load = libraryLoaders
): Promise<unknown> {
  return Promise.all([
    qc.prefetchQuery(librarySeriesQuery(libraryId, load)),
    qc.prefetchQuery(libraryOverrideQuery(libraryId, load)),
  ]);
}

/** A cover the shelf would show as an image rather than a letter placeholder. */
export function isLoadableCover(src: string | null | undefined): src is string {
  return (
    typeof src === "string" &&
    src !== "" &&
    (/^https?:\/\//i.test(src) || src.startsWith("/"))
  );
}

/** The first covers of the page after `page`, for warming before the user turns to it. */
export function nextPageCovers<T>(
  items: readonly T[],
  page: number,
  pageSize: number,
  coverOf: (item: T) => string | null | undefined
): string[] {
  const start = page * pageSize;
  return items
    .slice(start, start + NEXT_PAGE_WARM_COVERS)
    .map(coverOf)
    .filter(isLoadableCover);
}

const MAX_WARMED_COVERS = 256;
const warmed = new Set<string>();

/** Warm the HTTP cache without competing with visible covers or repeating recent requests. */
export function warmCovers(urls: readonly string[]): void {
  if (typeof Image === "undefined" || isConstrainedConnection()) return;
  for (const url of urls) {
    if (warmed.has(url)) continue;
    if (warmed.size >= MAX_WARMED_COVERS) {
      const oldest = warmed.values().next();
      if (!oldest.done) warmed.delete(oldest.value);
    }
    warmed.add(url);
    const image = new Image();
    image.decoding = "async";
    image.fetchPriority = "low";
    image.src = url;
  }
}
