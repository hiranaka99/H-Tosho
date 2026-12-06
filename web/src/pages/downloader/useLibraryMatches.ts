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

/**
 * Galleries asked about within this long of each other share one request:
 * sections of a page that resolve moments apart (Home's Following finds and
 * recommendations) are checked together instead of in sequence.
 */
export const LIBRARY_MATCH_COALESCE_MS = 50;
const queued = new Map<string, DoujinSearchResult>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** Check these galleries with the next batch; each is in flight until its reply. */
function queueChecks(items: readonly DoujinSearchResult[]) {
  for (const item of items) {
    const key = `${item.source}:${item.galleryId}`;
    inflight.add(key);
    queued.set(key, item);
  }
  if (!queued.size || flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const batch = [...queued.values()];
    queued.clear();
    for (let i = 0; i < batch.length; i += LIBRARY_MATCH_CHUNK)
      void checkChunk(batch.slice(i, i + LIBRARY_MATCH_CHUNK));
  }, LIBRARY_MATCH_COALESCE_MS);
}

async function checkChunk(chunk: DoujinSearchResult[]) {
  const chunkKeys = chunk.map((item) => `${item.source}:${item.galleryId}`);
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
    queueChecks(pending);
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
