import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  QueryClient,
  QueryObserver,
  type QueryKey,
} from "@tanstack/react-query";
import type { Job } from "../src/lib/api.js";
import { JOB_TYPES } from "../../server/src/contracts/jobs.js";
import { queryKeys } from "../src/lib/queryKeys.js";
import {
  createSettleTracker,
  type SettleTracker,
} from "../src/lib/settleTracker.js";

const task = (
  id: number,
  type: string,
  status: Job["status"],
  payload: Record<string, unknown> = {}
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

/** Every query a test watches, cached and not yet stale. */
const WATCHED: QueryKey[] = [
  queryKeys.librarySeries(4),
  queryKeys.libraries(),
  queryKeys.lowConfidence(),
  queryKeys.homeMatches(),
  queryKeys.homeUpdates(),
  queryKeys.homeActivity(),
  queryKeys.downloadsLibrary("1,2"),
  queryKeys.libraryOverride(4),
  queryKeys.series(195),
  queryKeys.series(7),
  queryKeys.watchedGalleryFeed("home"),
  queryKeys.watchedSearches(),
];

interface Harness {
  qc: QueryClient;
  tracker: SettleTracker;
  /** The server's Task list changes and the tracker's poll reads it. */
  poll(jobs: Job[]): Promise<void>;
  /** The watched queries the last polls made stale. */
  stale(): string[];
}

const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
});

async function harness(initial: Job[]): Promise<Harness> {
  const qc = new QueryClient();
  for (const key of WATCHED) qc.setQueryData(key, "cached");
  let current = initial;
  const tracker = createSettleTracker(qc, () => Promise.resolve(current));
  stops.push(tracker.start(), () => qc.clear());
  const poll = async (jobs: Job[]) => {
    current = jobs;
    await qc.refetchQueries({ queryKey: queryKeys.jobs() });
    await settled();
  };
  await poll(initial);
  return {
    qc,
    tracker,
    poll,
    stale: () =>
      WATCHED.filter((key) => qc.getQueryState(key)?.isInvalidated).map((key) =>
        JSON.stringify(key)
      ),
  };
}

/** Let the tracker's refreshes run. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test("Tasks already settled when the tracker first looks refresh nothing", async () => {
  const { stale } = await harness([task(1, "scan-new", "completed")]);
  assert.deepEqual(stale(), []);
});

test("a running Task refreshes nothing until it settles", async () => {
  const { poll, stale } = await harness([task(1, "scan-new", "running")]);
  await poll([task(1, "scan-new", "running")]);
  assert.deepEqual(stale(), []);
});

const apply = (status: Job["status"]) =>
  task(1275, "apply-series", status, { seriesId: 195 });

// Applying from a provider-update review queues a Task and closes the dialog
// at once. Only the Settle refresh can show the applied tags (25a2af5).
test("a settled apply refreshes provider updates and only its own series", async () => {
  const { poll, stale } = await harness([apply("queued")]);
  await poll([apply("completed")]);
  assert.ok(stale().includes('["home-updates"]'));
  assert.ok(stale().includes('["series",195]'));
  assert.ok(!stale().includes('["series",7]'));
});

test("a Task that drops out of the list between polls has settled", async () => {
  const { poll, stale } = await harness([
    task(3, "sync-series", "running", { seriesIds: [7] }),
  ]);
  await poll([]);
  assert.ok(stale().includes('["library-series",4]'));
  assert.ok(stale().includes('["series",7]'));
});

test("a short Task first seen already settled has settled", async () => {
  const { poll, stale } = await harness([]);
  await poll([task(9, "merge-series", "failed", { sourceSeriesIds: [7] })]);
  assert.ok(stale().includes('["series",7]'));
  assert.ok(!stale().includes('["series",195]'));
});

test("a series Task that names no series refreshes every series", async () => {
  const { poll, stale } = await harness([
    task(4, "sync-series", "running", { libraryId: 4 }),
  ]);
  await poll([task(4, "sync-series", "cancelled", { libraryId: 4 })]);
  assert.ok(stale().includes('["series",195]'));
  assert.ok(stale().includes('["series",7]'));
});

test("read-only Tasks refresh only what they write", async () => {
  const cases: [string, string[]][] = [
    ["scan-matchable", ['["home-matches"]']],
    ["refresh-matched", ['["home-updates"]']],
    ["clear-overrides", ['["library-override",4]']],
    [
      "check-watched-searches",
      ['["watched-gallery-feed","home"]', '["watched-searches"]'],
    ],
  ];
  for (const [type, expected] of cases) {
    const { poll, stale } = await harness([task(5, type, "running")]);
    await poll([task(5, type, "completed")]);
    assert.deepEqual(stale(), expected, type);
  }
});

test("every Task type refreshes something when it settles", async () => {
  for (const type of [...JOB_TYPES, "a-type-from-a-newer-server"]) {
    const { poll, stale } = await harness([task(6, type, "running")]);
    await poll([task(6, type, "completed")]);
    assert.ok(stale().length > 0, type);
  }
});

test("a Task is fresh once the active queries it made stale have refetched", async () => {
  const { qc, tracker, poll } = await harness([task(8, "scan-new", "running")]);
  let finishShelf!: () => void;
  const shelf = new QueryObserver(qc, {
    queryKey: queryKeys.librarySeries(4),
    queryFn: () =>
      new Promise<string>((resolve) => {
        finishShelf = () => resolve("refetched");
      }),
    staleTime: Infinity,
  });
  stops.push(shelf.subscribe(() => {}));
  let notified = 0;
  stops.push(tracker.subscribe(() => notified++));

  await poll([task(8, "scan-new", "completed")]);
  assert.equal(tracker.isFresh(8), false);

  finishShelf();
  await settled();
  assert.equal(tracker.isFresh(8), true);
  assert.equal(notified, 1);
  assert.equal(qc.getQueryData(queryKeys.librarySeries(4)), "refetched");
});
