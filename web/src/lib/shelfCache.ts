import type { QueryClient } from "@tanstack/react-query";
import type { SeriesRow } from "./api";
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
 * Refreshes what a change to some series of `libraries` made stale: those
 * libraries' shelves and the Review Queue with its count. Kavita's library
 * list and other libraries' shelves stay as they are. When no library is
 * known, every shelf is refreshed.
 */
export async function refreshSeriesShelves(
  qc: QueryClient,
  libraries: ReadonlySet<number>
): Promise<void> {
  const keys =
    libraries.size === 0
      ? [queryKeys.librarySeries()]
      : [
          ...[...libraries].map((id) => queryKeys.librarySeries(id)),
          queryKeys.librarySeries("review"),
        ];
  await Promise.all(
    [...keys, queryKeys.lowConfidence()].map((queryKey) =>
      qc.invalidateQueries({ queryKey })
    )
  );
}

/** A series whose match was just removed. Its saved Kavita tags stay. */
export const unmatchedRow = (row: SeriesRow): SeriesRow => ({
  ...row,
  status: "unmatched",
  providerId: null,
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

/**
 * The shelf as shown while sync Tasks for series `syncing` have not settled:
 * Kavita knows nothing of a sync until it is done, so a shelf refetched in the
 * meantime would otherwise drop the Syncing its cards were given. Returns
 * `rows` itself when no row changes.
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
