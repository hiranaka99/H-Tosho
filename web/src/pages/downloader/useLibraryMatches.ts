import * as React from "react";
import {
  api,
  type DoujinSearchResult,
  type DuplicateReport,
} from "../../lib/api";
import {
  LIBRARY_MATCH_CHUNK,
  pruneLibraryMatchCache,
  selectUncheckedGalleries,
  type LibraryMatchCacheEntry,
} from "../../lib/libraryMatchBatcher";
import { useStableValue } from "../../lib/useStableValue";

const MAX_CACHE_ENTRIES = 1000;
/** Replaced, never mutated, once published, so a render can read it as a snapshot. */
let matchCache: ReadonlyMap<string, LibraryMatchCacheEntry> = new Map();
const inflight = new Set<string>();
const listeners = new Set<() => void>();
let lastResetKey: string | null = null;

function publish(next: ReadonlyMap<string, LibraryMatchCacheEntry>) {
  matchCache = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getMatchCache() {
  return matchCache;
}

export function clearLibraryMatchCache(): void {
  lastResetKey = null;
  publish(new Map());
}

function sameReports(
  a: ReadonlyMap<string, DuplicateReport>,
  b: ReadonlyMap<string, DuplicateReport>
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, report] of a) if (b.get(key) !== report) return false;
  return true;
}

/**
 * Incrementally fetch `/api/downloads/library-matches` only for galleries not
 * yet cached within `ttlMs` (including 0-match results), shared across mounts.
 * A cached report stays on screen until its refetch replaces it.
 */
export function useLibraryMatchReports(
  items: readonly DoujinSearchResult[],
  options?: { resetKey?: string | null; ttlMs?: number }
): ReadonlyMap<string, DuplicateReport> {
  const resetKey = options?.resetKey ?? null;
  const ttlMs = options?.ttlMs ?? 60_000;
  const cache = React.useSyncExternalStore(subscribe, getMatchCache);

  const itemsKey = React.useMemo(() => {
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const item of items) {
      const key = `${item.source}:${item.galleryId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys.join(",");
  }, [items]);

  // Reads the latest items without refetching when only their identity changes.
  const checkUnchecked = React.useEffectEvent(() => {
    if (resetKey !== null) {
      if (lastResetKey !== null && lastResetKey !== resetKey)
        publish(new Map());
      lastResetKey = resetKey;
    }

    const unchecked = selectUncheckedGalleries(
      items,
      matchCache,
      Date.now(),
      ttlMs
    );
    const pending: DoujinSearchResult[] = [];
    for (const chunk of unchecked) {
      for (const item of chunk) {
        const key = `${item.source}:${item.galleryId}`;
        if (!inflight.has(key)) pending.push(item);
      }
    }
    if (!pending.length) return;

    const chunks: DoujinSearchResult[][] = [];
    for (let i = 0; i < pending.length; i += LIBRARY_MATCH_CHUNK) {
      chunks.push(pending.slice(i, i + LIBRARY_MATCH_CHUNK));
    }

    for (const chunk of chunks) {
      const chunkKeys = chunk.map((item) => `${item.source}:${item.galleryId}`);
      for (const key of chunkKeys) inflight.add(key);
      void (async () => {
        try {
          const response = await api.libraryMatches(chunk);
          const fetchedAt = Date.now();
          const byKey = new Map<string, DuplicateReport>();
          for (const report of response.reports) {
            byKey.set(`${report.source}:${report.galleryId}`, report);
          }
          const next = new Map(matchCache);
          for (const key of chunkKeys) {
            // Re-insert so recently checked entries stay at the tail of Map order.
            next.delete(key);
            next.set(key, { report: byKey.get(key) ?? null, fetchedAt });
          }
          pruneLibraryMatchCache(next, MAX_CACHE_ENTRIES);
          publish(next);
        } catch {
          // Leave uncached so future renders/retries can re-check transient errors.
        } finally {
          for (const key of chunkKeys) inflight.delete(key);
        }
      })();
    }
  });
  React.useEffect(() => {
    checkUnchecked();
  }, [itemsKey, resetKey, ttlMs]);

  const nextResult = React.useMemo(() => {
    const result = new Map<string, DuplicateReport>();
    for (const item of items) {
      const key = `${item.source}:${item.galleryId}`;
      if (result.has(key)) continue;
      const report = cache.get(key)?.report;
      if (report) result.set(key, report);
    }
    return result;
  }, [items, cache]);

  return useStableValue(nextResult, sameReports);
}
