import type { DoujinSearchResult } from "./api/doujin";
import type { DuplicateReport } from "./api/downloads";

/** POST /api/downloads/library-matches accepts at most this many galleries per request. */
export const LIBRARY_MATCH_CHUNK = 100;

export interface LibraryMatchCacheEntry {
  report: DuplicateReport | null;
  fetchedAt: number;
}

const LIBRARY_MATCH_TTL_MS = 5 * 60_000;

/** The galleries whose entry in `cache` is missing or stale. */
export function selectUncheckedGalleries(
  items: readonly DoujinSearchResult[],
  cache: ReadonlyMap<string, LibraryMatchCacheEntry>,
  now: number
): DoujinSearchResult[] {
  return items.filter((item) => {
    const cached = cache.get(`${item.source}:${item.galleryId}`);
    return !cached || now - cached.fetchedAt >= LIBRARY_MATCH_TTL_MS;
  });
}

/** Evict oldest entries in Map insertion order until `cache.size <= maxEntries`. */
export function pruneLibraryMatchCache(
  cache: Map<string, unknown>,
  maxEntries: number
): void {
  const limit = Math.max(0, maxEntries);
  while (cache.size > limit) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}
