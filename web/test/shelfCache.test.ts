import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient, type QueryKey } from "@tanstack/react-query";
import type { Job } from "../src/lib/api/jobs.js";
import type { SeriesRow } from "../src/lib/api/libraries.js";
import { queryKeys } from "../src/lib/queryKeys.js";
import {
  patchShelfSeries,
  refreshSeriesShelves,
  showSyncing,
  syncingSeries,
  syncingRow,
  unmatchedRow,
  withCover,
} from "../src/lib/shelfCache.js";

const row = (id: number, overrides: Partial<SeriesRow> = {}): SeriesRow => ({
  id,
  name: `Series ${id}`,
  status: "matched",
  providerId: "anilist",
  matchScore: 0.6,
  confirmed: false,
  lastSyncedAt: "2026-12-01T00:00:00Z",
  artists: ["Some Artist"],
  tags: ["Romance"],
  cover: `/api/kavita/series/${id}/cover?v=old`,
  ...overrides,
});

/** Library 4 holds series 1 and 2, library 9 holds series 3; the Review Queue lists 1. */
function cache() {
  const qc = new QueryClient();
  qc.setQueryData(queryKeys.librarySeries(4), [row(1), row(2)]);
  qc.setQueryData(queryKeys.librarySeries(9), [row(3)]);
  qc.setQueryData(queryKeys.librarySeries("review"), [
    row(1, { libraryId: 4, libraryName: "Manga" }),
  ]);
  qc.setQueryData(queryKeys.libraries(), [{ id: 4 }, { id: 9 }]);
  qc.setQueryData(queryKeys.lowConfidence(), { count: 1, threshold: 0.8 });
  return qc;
}

const shelf = (qc: QueryClient, scope: number | "review") =>
  qc.getQueryData<SeriesRow[]>(queryKeys.librarySeries(scope));
const stale = (qc: QueryClient, key: QueryKey) =>
  qc.getQueryState(key)?.isInvalidated ?? false;

test("an unmatched series changes in every cached shelf that lists it, and nowhere else", () => {
  const qc = cache();
  const untouched = shelf(qc, 9);
  const neighbour = shelf(qc, 4)![1];
  const libraries = patchShelfSeries(qc, [1], unmatchedRow);
  assert.deepEqual([...libraries], [4]);
  const [patched, other] = shelf(qc, 4)!;
  assert.equal(patched.status, "unmatched");
  assert.equal(patched.providerId, null);
  assert.equal(patched.matchScore, null);
  assert.equal(patched.confirmed, false);
  assert.deepEqual(patched.artists, []);
  assert.deepEqual(patched.tags, ["Romance"]);
  // Unchanged rows keep their identity, so their memoized cards do not re-render.
  assert.equal(other, neighbour);
  assert.equal(shelf(qc, "review")![0].status, "unmatched");
  assert.equal(shelf(qc, 9), untouched);
});

test("a series listed only in the Review Queue still names its library", () => {
  const qc = new QueryClient();
  qc.setQueryData(queryKeys.librarySeries("review"), [
    row(7, { libraryId: 12 }),
  ]);
  assert.deepEqual([...patchShelfSeries(qc, [7], unmatchedRow)], [12]);
});

test("a series being synced shows Syncing", () => {
  const qc = cache();
  patchShelfSeries(qc, [2], syncingRow);
  assert.equal(shelf(qc, 4)![1].status, "syncing");
});

test("a repaired cover replaces the series' cover in every shelf that lists it", () => {
  const qc = cache();
  patchShelfSeries(qc, [1], withCover("/api/kavita/series/1/cover?v=repair-1"));
  assert.equal(shelf(qc, 4)![0].cover, "/api/kavita/series/1/cover?v=repair-1");
  assert.equal(
    shelf(qc, "review")![0].cover,
    "/api/kavita/series/1/cover?v=repair-1"
  );
  assert.equal(shelf(qc, 4)![0].status, "matched");
});

test("refreshing after a series change refreshes its library's shelf and the Review Queue only", async () => {
  const qc = cache();
  await refreshSeriesShelves(qc, new Set([4]));
  assert.equal(stale(qc, queryKeys.librarySeries(4)), true);
  assert.equal(stale(qc, queryKeys.librarySeries("review")), true);
  assert.equal(stale(qc, queryKeys.lowConfidence()), true);
  assert.equal(stale(qc, queryKeys.librarySeries(9)), false);
  assert.equal(stale(qc, queryKeys.libraries()), false);
});

test("a series change in no known library refreshes every shelf, but not the library list", async () => {
  const qc = cache();
  await refreshSeriesShelves(qc, new Set());
  assert.equal(stale(qc, queryKeys.librarySeries(4)), true);
  assert.equal(stale(qc, queryKeys.librarySeries(9)), true);
  assert.equal(stale(qc, queryKeys.libraries()), false);
});

test("a series with an unsettled sync Task shows Syncing whatever Kavita last said", () => {
  const rows = [row(1), row(2, { status: "unmatched" })];
  const shown = showSyncing(rows, [2, 99]);
  assert.deepEqual(
    shown.map((entry) => entry.status),
    ["matched", "syncing"]
  );
  assert.equal(shown[0], rows[0]);
  // Nothing syncing: the very same list, so nothing downstream recomputes.
  assert.equal(showSyncing(rows, []), rows);
  assert.equal(showSyncing(rows, [99]), rows);
});

const job = (
  id: number,
  type: string,
  status: Job["status"],
  payload: Record<string, unknown>
): Job => ({
  id,
  type,
  payload,
  status,
  progressCurrent: 0,
  progressTotal: 1,
  result: null,
  errorMessage: null,
  createdAt: "2026-12-02T00:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  dismissedAt: null,
});

test("an unsettled apply or sync shows the series it names Syncing", () => {
  const jobs = [
    job(1, "apply-series", "running", { seriesId: 5 }),
    job(2, "sync-series", "queued", { seriesIds: [6, 7] }),
    job(3, "sync-series", "running", { libraryId: 4 }),
    job(4, "match-series", "running", { seriesId: 8 }),
    job(5, "sync-series", "completed", { seriesIds: [9] }),
  ];
  assert.deepEqual(syncingSeries(jobs, new Set()), [5, 6, 7]);
});

test("a sync stays Syncing until the refetch its Settle started lands", () => {
  const jobs = [
    job(1, "apply-series", "completed", { seriesId: 5 }),
    job(2, "sync-series", "failed", { seriesIds: [6] }),
  ];
  assert.deepEqual(syncingSeries(jobs, new Set([1, 2])), [5, 6]);
  assert.deepEqual(syncingSeries(jobs, new Set([2])), [6]);
});
