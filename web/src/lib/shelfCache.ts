import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { Job } from "./api/jobs";
import type { SeriesRow } from "./api/libraries";
import { isActive } from "./jobStatus";
import { queryKeys } from "./queryKeys";

/**
 * Changes to a few series on the cached shelves (every library's series shelf
 * and the Review Queue), made the moment the server accepts the change, so a
 * card updates without waiting for a refetch of its whole library.
 */

/**
 * Rewrites the rows of series `ids` in every cached shelf that lists them;
 * other rows keep their identity. Returns the libraries those series belong
 * to, as far as the cache knows.
 */
export function patchShelfSeries(
  qc: QueryClient,
  ids: Iterable<number>,
  patch: (row: SeriesRow) => SeriesRow
): Set<number> {
  const targets = new Set(ids);
  const libraries = new Set<number>();
  for (const [key, rows] of qc.getQueriesData<SeriesRow[]>({
    queryKey: queryKeys.librarySeries(),
  })) {
    if (!rows?.some((row) => targets.has(row.id))) continue;
    const scope = key[1];
    for (const row of rows) {
      if (!targets.has(row.id)) continue;
      if (typeof scope === "number") libraries.add(scope);
      else if (typeof row.libraryId === "number") libraries.add(row.libraryId);
    }
    qc.setQueryData<SeriesRow[]>(key, (current) =>
      current?.map((row) => (targets.has(row.id) ? patch(row) : row))
    );
  }
  return libraries;
}

/**
 * The shelves a change to some series of `libraries` makes stale: those
 * libraries' shelves and the Review Queue. When no library is known, every
 * shelf.
 */
export function seriesShelfKeys(libraries: Iterable<number>): QueryKey[] {
  const ids = [...libraries];
  return ids.length === 0
    ? [queryKeys.librarySeries()]
    : [
        ...ids.map((id) => queryKeys.librarySeries(id)),
        queryKeys.librarySeries("review"),
      ];
}

/**
 * Refreshes what a change to some series of `libraries` made stale: their
 * shelves (see `seriesShelfKeys`) and the Review Queue's count. Kavita's
 * library list and other libraries' shelves stay as they are.
 */
export async function refreshSeriesShelves(
  qc: QueryClient,
  libraries: ReadonlySet<number>
): Promise<void> {
  await Promise.all(
    [...seriesShelfKeys(libraries), queryKeys.lowConfidence()].map((queryKey) =>
      qc.invalidateQueries({ queryKey })
    )
  );
}

/** A series whose match was just removed. Its saved Kavita tags stay. */
export const unmatchedRow = (row: SeriesRow): SeriesRow => ({
  ...row,
  status: "unmatched",
  providerId: null,
  providerSeriesId: null,
  matchScore: null,
  confirmed: false,
  errorMessage: null,
  artists: [],
});

/** A series with an Apply & Sync Task queued that has not settled yet. */
export const syncingRow = (row: SeriesRow): SeriesRow => ({
  ...row,
  status: "syncing",
  errorMessage: null,
});

/** Task types that sync the series their payload names into Kavita. */
const SYNC_TASKS: ReadonlySet<string> = new Set([
  "apply-series",
  "sync-series",
]);

/**
 * Series that sync Tasks name, while those Tasks are unsettled or `settling`
 * (settled, with the shelf refetch their Settle started still on its way), in
 * the Task list's order. Until that refetch lands, the cached shelf can still
 * hold a row read from Kavita mid-sync, before the sync reached it.
 */
export function syncingSeries(
  jobs: readonly Job[],
  settling: ReadonlySet<number>
): number[] {
  const ids: number[] = [];
  for (const job of jobs) {
    if (!SYNC_TASKS.has(job.type) || !(isActive(job) || settling.has(job.id)))
      continue;
    const { seriesId, seriesIds } = job.payload;
    if (typeof seriesId === "number") ids.push(seriesId);
    if (Array.isArray(seriesIds))
      for (const id of seriesIds) if (typeof id === "number") ids.push(id);
  }
  return ids;
}

/**
 * The shelf as shown while series `syncing` (see `syncingSeries`) sync:
 * Kavita knows nothing of a sync until its Task has settled, so a shelf
 * refetched in the meantime would otherwise drop the Syncing its cards were
 * given. Returns `rows` itself when no row changes.
 */
export function showSyncing(
  rows: readonly SeriesRow[],
  syncing: readonly number[]
): readonly SeriesRow[] {
  if (syncing.length === 0) return rows;
  const ids = new Set(syncing);
  let changed = false;
  const shown = rows.map((row) => {
    if (!ids.has(row.id) || row.status === "syncing") return row;
    changed = true;
    return syncingRow(row);
  });
  return changed ? shown : rows;
}

/** A series whose cover Kavita just regenerated, under a URL not served before. */
export const withCover =
  (cover: string) =>
  (row: SeriesRow): SeriesRow => ({ ...row, cover });
