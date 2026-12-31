import type { QueryClient } from "@tanstack/react-query";
import type {
  WatchedSearch,
  WatchedSearchSummary,
} from "../../../../server/src/contracts/following";
import { queryKeys } from "../../lib/queryKeys";

/**
 * The cached watch listings: the slim one (Search and Following) and the one
 * with latest finds (the Watches view). An edit writes both, each in its own shape.
 */
const WATCH_LISTINGS = [
  queryKeys.watchedSearchSummaries(),
  queryKeys.watchedSearchesWithResults(),
] as const;

/** The fields a watch edit can change; never its latest finds. */
export type WatchFields = Partial<Omit<WatchedSearchSummary, "id">>;

/**
 * Merges fields into one watch in every cached listing, keeping the identity
 * of every other watch so memoized rows stay put. `accept` sees the cached
 * watch and may refuse the write (for one a newer save already replaced).
 */
function patchCachedWatch(
  qc: QueryClient,
  id: number,
  fields: WatchFields,
  accept: (cached: WatchedSearchSummary) => boolean = () => true
): void {
  for (const key of WATCH_LISTINGS)
    qc.setQueryData<WatchedSearchSummary[]>(key, (current) =>
      current?.map((watch) =>
        watch.id === id && accept(watch) ? { ...watch, ...fields } : watch
      )
    );
}

/** A watch's listing fields, without its latest finds. */
function summaryFields(
  watch: WatchedSearchSummary & { lastResults?: unknown }
): WatchFields {
  const { id: _id, lastResults: _lastResults, ...fields } = watch;
  return fields;
}

/**
 * Shows a watch edit at once. Returns the undo for a failed request, which
 * restores the watch unless a newer save has replaced it meanwhile.
 */
export function editCachedWatch(
  qc: QueryClient,
  watch: WatchedSearchSummary,
  fields: WatchFields
): () => void {
  // A listing fetched before the edit must not land on top of it.
  for (const key of WATCH_LISTINGS) void qc.cancelQueries({ queryKey: key });
  const before = summaryFields(watch);

  patchCachedWatch(qc, watch.id, fields);
  return () =>
    patchCachedWatch(
      qc,
      watch.id,
      before,
      (cached) => cached.revision === watch.revision
    );
}

/** Writes a watch the server returned into every listing, unless a newer one is cached. */
export function writeCachedWatch(
  qc: QueryClient,
  saved: WatchedSearchSummary
): void {
  patchCachedWatch(
    qc,
    saved.id,
    summaryFields(saved),
    (cached) => cached.revision <= saved.revision
  );
}

/** Adds a watch the server returned to every cached listing, each in its own shape. */
export function addCachedWatch(qc: QueryClient, saved: WatchedSearch): void {
  const { lastResults: _lastResults, ...summary } = saved;
  const [summaries, withResults] = WATCH_LISTINGS;
  for (const [key, watch] of [
    [summaries, summary],
    [withResults, saved],
  ] as const)
    qc.setQueryData<WatchedSearchSummary[]>(key, (current) =>
      current && !current.some((item) => item.id === watch.id)
        ? [...current, watch]
        : current
    );
}

/**
 * Removes a watch from every cached listing. Returns the undo, which puts it
 * back where it was unless it is listed again meanwhile.
 */
export function removeCachedWatch(qc: QueryClient, id: number): () => void {
  const restores = WATCH_LISTINGS.map((key) => {
    const watches = qc.getQueryData<WatchedSearchSummary[]>(key);
    const index = watches?.findIndex((watch) => watch.id === id) ?? -1;
    if (!watches || index < 0) return () => {};
    const removed = watches[index];
    qc.setQueryData<WatchedSearchSummary[]>(key, (current) =>
      current?.filter((watch) => watch.id !== id)
    );
    return () =>
      qc.setQueryData<WatchedSearchSummary[]>(key, (current) =>
        current && !current.some((watch) => watch.id === id)
          ? current.toSpliced(index, 0, removed)
          : current
      );
  });
  return () => {
    for (const restore of restores) restore();
  };
}
