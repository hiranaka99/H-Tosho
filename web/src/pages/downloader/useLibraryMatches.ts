import * as React from "react";
import type { DoujinSearchResult } from "../../lib/api/doujin";
import {
  libraryMatches,
  type DownloadedGallery,
  type DuplicateReport,
} from "../../lib/api/downloads";
import {
  LIBRARY_MATCH_CHUNK,
  pruneLibraryMatchCache,
  selectUncheckedGalleries,
  type LibraryMatchCacheEntry,
} from "../../lib/libraryMatchBatcher";
import { useStableValue } from "../../lib/useStableValue";
import { galleryKey } from "./ownership";

const MAX_CACHE_ENTRIES = 1000;
/** Replaced, never mutated, once published, so a render can read it as a snapshot. */
let matchCache: ReadonlyMap<string, LibraryMatchCacheEntry> = new Map();
const listeners = new Set<() => void>();
const evictionListeners = new Set<(keys: ReadonlySet<string>) => void>();
let lastCompleted: readonly DownloadedGallery[] | undefined;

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

/**
 * Galleries asked about within this long of each other share one request:
 * sections of a page that resolve moments apart (Home's Following finds and
 * recommendations) are checked together instead of in sequence.
 */
export const LIBRARY_MATCH_COALESCE_MS = 50;
interface MatchCheck {
  key: string;
  item: DoujinSearchResult;
}
const queued = new Map<string, MatchCheck>();
const inflight = new Map<string, MatchCheck>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** Check these galleries with the next batch; each is in flight until its reply. */
function queueChecks(items: readonly DoujinSearchResult[]) {
  for (const item of items) {
    const key = galleryKey(item);
    if (inflight.has(key)) continue;
    const check = { key, item };
    inflight.set(key, check);
    queued.set(key, check);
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

async function checkChunk(chunk: MatchCheck[]) {
  try {
    const response = await libraryMatches(chunk.map(({ item }) => item));
    const fetchedAt = Date.now();
    const byKey = new Map(
      response.reports.map((report) => [galleryKey(report), report])
    );
    let next: Map<string, LibraryMatchCacheEntry> | undefined;
    for (const check of chunk) {
      const { key } = check;
      if (inflight.get(key) !== check) continue;
      next ??= new Map(matchCache);
      // Re-insert so recently checked entries stay at the tail of Map order.
      next.delete(key);
      next.set(key, { report: byKey.get(key) ?? null, fetchedAt });
    }
    if (next) {
      pruneLibraryMatchCache(next, MAX_CACHE_ENTRIES);
      publish(next);
    }
  } catch {
    // Leave uncached so future renders/retries can re-check transient errors.
  } finally {
    for (const check of chunk)
      if (inflight.get(check.key) === check) inflight.delete(check.key);
  }
}

const completionKey = (item: DownloadedGallery) =>
  JSON.stringify([galleryKey(item), item.finishedAt]);

/**
 * Evict the reports of galleries whose completed downloads changed: one that
 * just completed, or one removed from the download history, may have a
 * different verdict now. Uses the full history, since a stream snapshot only
 * includes recent completions.
 */
function observeCompleted(completed: readonly DownloadedGallery[] | undefined) {
  if (!completed || completed === lastCompleted) return;
  const previous = lastCompleted;
  lastCompleted = completed;
  if (!previous) return; // Startup history is the baseline.

  const before = new Set(previous.map(completionKey));
  const after = new Set(completed.map(completionKey));
  const evicted = new Set<string>();
  for (const item of completed)
    if (!before.has(completionKey(item))) evicted.add(galleryKey(item));
  for (const item of previous)
    if (!after.has(completionKey(item))) evicted.add(galleryKey(item));
  let next: Map<string, LibraryMatchCacheEntry> | undefined;
  for (const key of evicted) {
    if (matchCache.has(key)) {
      next ??= new Map(matchCache);
      next.delete(key);
    }
    // Checks already sent can return the earlier verdict. A check still in
    // the batching window will see the change when it is sent.
    if (!queued.has(key)) inflight.delete(key);
  }
  if (next) publish(next);
  if (evicted.size) for (const listener of evictionListeners) listener(evicted);
}

/**
 * Evict cached library-match reports for specific galleries (e.g. after linking
 * or unlinking a local .cbz archive via "Already have it") so any mounted
 * Search/Discover view immediately rechecks them.
 */
export function invalidateLibraryMatches(keys: Iterable<string>): void {
  const evicted = new Set<string>();
  let next: Map<string, LibraryMatchCacheEntry> | undefined;
  for (const key of keys) {
    evicted.add(key);
    if (matchCache.has(key)) {
      next ??= new Map(matchCache);
      next.delete(key);
    }
    if (!queued.has(key)) inflight.delete(key);
  }
  if (next) publish(next);
  if (evicted.size) for (const listener of evictionListeners) listener(evicted);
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
  options?: { completed?: readonly DownloadedGallery[]; ttlMs?: number }
): ReadonlyMap<string, DuplicateReport> {
  const completed = options?.completed;
  const ttlMs = options?.ttlMs;
  const cache = React.useSyncExternalStore(subscribe, getMatchCache);

  const itemsKey = React.useMemo(() => {
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const item of items) {
      const key = galleryKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys.join(",");
  }, [items]);

  // Reads the latest items without refetching when only their identity changes.
  const checkUnchecked = React.useEffectEvent(() => {
    const unchecked = selectUncheckedGalleries(
      items,
      matchCache,
      Date.now(),
      ttlMs
    );
    for (const chunk of unchecked) queueChecks(chunk);
  });
  const recheckEvicted = React.useEffectEvent((keys: ReadonlySet<string>) => {
    queueChecks(items.filter((item) => keys.has(galleryKey(item))));
  });
  React.useEffect(() => {
    const onEviction = (keys: ReadonlySet<string>) => recheckEvicted(keys);
    evictionListeners.add(onEviction);
    return () => {
      evictionListeners.delete(onEviction);
    };
  }, []);
  React.useEffect(() => {
    observeCompleted(completed);
  }, [completed]);
  React.useEffect(() => {
    checkUnchecked();
  }, [itemsKey, ttlMs]);

  const nextResult = React.useMemo(() => {
    const result = new Map<string, DuplicateReport>();
    for (const item of items) {
      const key = galleryKey(item);
      if (result.has(key)) continue;
      const report = cache.get(key)?.report;
      if (report) result.set(key, report);
    }
    return result;
  }, [items, cache]);

  return useStableValue(nextResult, sameReports);
}
