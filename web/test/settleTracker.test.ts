import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  QueryClient,
  QueryObserver,
  type QueryKey,
} from "@tanstack/react-query";
import type { DownloadTask } from "../src/lib/api/downloads.js";
import type { Job } from "../src/lib/api/jobs.js";
import { downloadState } from "../../server/src/contracts/downloads.js";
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
  queryKeys.librarySeries(9),
  queryKeys.librarySeries("review"),
  queryKeys.libraries(),
  queryKeys.lowConfidence(),
  queryKeys.homeMatches(),
  queryKeys.homeUpdates(),
  queryKeys.homeActivity(),
  queryKeys.downloadsLibrary(1),
  queryKeys.libraryOverride(4),
  queryKeys.series(195),
  queryKeys.series(7),
  queryKeys.appliedCover(195),
  queryKeys.appliedCover(7),
  queryKeys.volumeCovers(195, "mangadex", "md-195"),
  queryKeys.volumeCovers(7, "mangadex", "md-7"),
  queryKeys.metadataHistory(195),
  queryKeys.metadataHistory(7),
  queryKeys.metadataHistoryDetail(195, "op-1"),
  queryKeys.metadataHistoryDetail(7, "op-2"),
  queryKeys.watchedGalleryFeed("home"),
  queryKeys.watchedSearches(),
  queryKeys.betterEditions("waiting"),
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
  assert.ok(stale().includes('["applied-cover",195]'));
  assert.ok(stale().includes('["volume-covers",195,"mangadex","md-195"]'));
  assert.ok(stale().includes('["metadata-history",195]'));
  assert.ok(stale().includes('["metadata-history-detail",195,"op-1"]'));
  assert.ok(!stale().includes('["series",7]'));
  assert.ok(!stale().includes('["applied-cover",7]'));
  assert.ok(!stale().includes('["volume-covers",7,"mangadex","md-7"]'));
  assert.ok(!stale().includes('["metadata-history",7]'));
  assert.ok(!stale().includes('["metadata-history-detail",7,"op-2"]'));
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

test("library scans and matches refresh only their shelf and the Review Queue", async () => {
  for (const type of [
    "match-library",
    "match-unmatched",
    "scan-new",
    "scan-downloaded",
  ]) {
    const running = task(18, type, "running");
    if (type === "scan-downloaded")
      running.context = { series: [], libraryId: 4 };
    else running.payload.libraryId = 4;
    const { poll, stale } = await harness([running]);
    await poll([{ ...running, status: "completed" }]);
    assert.ok(stale().includes('["library-series",4]'), type);
    assert.ok(stale().includes('["library-series","review"]'), type);
    assert.ok(stale().includes('["low-confidence"]'), type);
    assert.ok(!stale().includes('["library-series",9]'), type);
  }
});

test("metadata matches leave libraries and download import states cached even without a library ID", async () => {
  for (const type of ["match-library", "match-unmatched", "match-series"]) {
    const { poll, stale } = await harness([]);
    await poll([task(19, type, "completed")]);
    assert.ok(stale().includes('["library-series",4]'), type);
    assert.ok(stale().includes('["library-series",9]'), type);
    assert.ok(!stale().includes('["libraries"]'), type);
    assert.ok(!stale().includes('["downloads-library",1]'), type);
  }
});

test("a retried download scan refreshes only the failed badge for its path even after the original Task aged out", async () => {
  const { qc, poll } = await harness([]);
  for (const id of [1, 2]) {
    qc.setQueryData(queryKeys.downloadsLibrary(id), {
      state: "failed",
      jobId: id,
      scanPath: `/out/${id}.cbz`,
      message: "Failed",
    });
  }
  await poll([
    task(120, "scan-downloaded", "completed", { path: "/out/2.cbz" }),
  ]);
  assert.equal(
    qc.getQueryState(queryKeys.downloadsLibrary(2))?.isInvalidated,
    true
  );
  assert.equal(
    qc.getQueryState(queryKeys.downloadsLibrary(1))?.isInvalidated,
    false
  );
});

test("scans refresh importing and unresolved downloads, preserving imported and failed results", async () => {
  for (const type of ["scan-downloaded", "scan-new"]) {
    const { qc, poll } = await harness([]);
    qc.setQueryData(queryKeys.downloadsLibrary(1), {
      state: "imported",
      jobId: 10,
      series: [],
      review: false,
    });
    qc.setQueryData(queryKeys.downloadsLibrary(2), {
      state: "failed",
      jobId: 11,
      message: null,
    });
    qc.setQueryData(queryKeys.downloadsLibrary(3), {
      state: "importing",
      jobId: 20,
    });
    qc.setQueryData(queryKeys.downloadsLibrary(4), null);
    await poll([task(20, type, "completed", { libraryId: 4 })]);
    for (const [id, refresh] of [
      [1, false],
      [2, false],
      [3, true],
      [4, true],
    ] as const) {
      assert.equal(
        qc.getQueryState(queryKeys.downloadsLibrary(id))?.isInvalidated,
        refresh,
        `${type} download ${id}`
      );
    }
  }
});

/** The series-scoped Task types: each touches series in one library. */
const SERIES_SCOPED = [
  "apply-series",
  "sync-series",
  "match-series",
  "edit-comicinfo",
  "restore-metadata",
  "delete-series",
  "delete-archive",
];

test("a series Task that knows its library refreshes only that shelf and the Review Queue", async () => {
  for (const type of SERIES_SCOPED) {
    const running = task(10, type, "running", { seriesId: 195 });
    running.context = { series: [{ id: 195, name: "A" }], libraryId: 4 };
    const { poll, stale } = await harness([running]);
    await poll([{ ...running, status: "completed" }]);
    assert.ok(stale().includes('["library-series",4]'), type);
    assert.ok(stale().includes('["library-series","review"]'), type);
    assert.ok(stale().includes('["low-confidence"]'), type);
    assert.ok(!stale().includes('["library-series",9]'), type);
  }
});

// Kavita's library list holds names and folders; no series Task changes them.
test("a series Task does not refresh the Kavita library list", async () => {
  for (const type of SERIES_SCOPED) {
    const { poll, stale } = await harness([
      task(11, type, "running", { seriesId: 195 }),
    ]);
    await poll([task(11, type, "completed", { seriesId: 195 })]);
    assert.ok(stale().includes('["series",195]'), type);
    assert.ok(!stale().includes('["libraries"]'), type);
  }
});

test("a series Task's payload can name its library", async () => {
  const { poll, stale } = await harness([
    task(12, "sync-series", "running", { libraryId: 9 }),
  ]);
  await poll([task(12, "sync-series", "completed", { libraryId: 9 })]);
  assert.ok(stale().includes('["library-series",9]'));
  assert.ok(!stale().includes('["library-series",4]'));
});

for (const [description, namesSeries, dropsOut] of [
  ["a series ComicInfo save", true, false],
  ["a series ComicInfo save that drops out of the Task list", true, true],
  ["a path-only ComicInfo save", false, false],
] as const) {
  test(`${description} refreshes its archive and affected listings on Settle`, async () => {
    const file = "/library/195/chapter.cbz";
    const running = task(14, "edit-comicinfo", "running", {
      path: file,
      ...(namesSeries ? { seriesId: 195 } : {}),
    });
    const { qc, poll } = await harness([running]);
    const readers: [QueryKey, boolean][] = [
      [queryKeys.cbzComicInfo(file), true],
      [queryKeys.cbzComicInfo("/library/195/other.cbz"), false],
      [queryKeys.cbzSeriesFiles(195), true],
      [queryKeys.cbzSeriesPreview(195), true],
      [queryKeys.cbzSeriesFiles(7), !namesSeries],
      [queryKeys.cbzSeriesPreview(7), !namesSeries],
    ];
    for (const [key] of readers) qc.setQueryData(key, "cached");
    await poll(dropsOut ? [] : [{ ...running, status: "completed" }]);
    for (const [queryKey, shouldRefresh] of readers) {
      assert.equal(
        await qc.fetchQuery({
          queryKey,
          queryFn: () => "refetched",
          staleTime: Infinity,
        }),
        shouldRefresh ? "refetched" : "cached",
        JSON.stringify(queryKey)
      );
    }
  });
}

test("a series Task with no known library refreshes every shelf", async () => {
  for (const type of SERIES_SCOPED) {
    const { poll, stale } = await harness([
      task(13, type, "running", { seriesId: 195 }),
    ]);
    // Dropping out of the list settles it from what the tracker remembered.
    await poll([]);
    for (const shelf of [4, 9, "review"] as const)
      assert.ok(
        stale().includes(JSON.stringify(queryKeys.librarySeries(shelf))),
        `${type} ${shelf}`
      );
  }
});

test("read-only Tasks refresh only what they write", async () => {
  const cases: [string, string[]][] = [
    ["scan-matchable", ['["home-matches"]']],
    ["refresh-matched", ['["home-updates"]']],
    [
      "clear-overrides",
      ['["home-matches"]', '["home-updates"]', '["library-override",4]'],
    ],
    [
      "check-watched-searches",
      ['["watched-gallery-feed","home"]', '["watched-searches"]'],
    ],
    ["find-better-editions", ['["better-editions","waiting"]']],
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
  const notifiedWhileSettling = notified;

  finishShelf();
  await settled();
  assert.equal(tracker.isFresh(8), true);
  assert.equal(notified, notifiedWhileSettling + 1);
  assert.equal(qc.getQueryData(queryKeys.librarySeries(4)), "refetched");
});

test("a settled Task is settling until the queries it made stale have refetched", async () => {
  const { qc, tracker, poll } = await harness([
    task(8, "sync-series", "running", { seriesIds: [7], libraryId: 4 }),
  ]);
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
  assert.deepEqual([...tracker.settling()], []);

  await poll([
    task(8, "sync-series", "completed", { seriesIds: [7], libraryId: 4 }),
  ]);
  assert.deepEqual([...tracker.settling()], [8]);
  assert.equal(notified, 1);
  // The same snapshot until it changes, so React can subscribe to it.
  assert.equal(tracker.settling(), tracker.settling());

  finishShelf();
  await settled();
  assert.deepEqual([...tracker.settling()], []);
  assert.equal(tracker.isFresh(8), true);
});

type DownloadPhase =
  | "queued"
  | "downloading"
  | "paused"
  | "completed"
  | "failed"
  | "retry-wait"
  | "cancelled";

/** A download in one phase of its life, with the state the server derives. */
const download = (id: number, phase: DownloadPhase): DownloadTask => {
  const status: DownloadTask["status"] =
    phase === "retry-wait" || phase === "cancelled" ? "failed" : phase;
  const errorCode = phase === "cancelled" ? "cancelled" : null;
  const retryAt = phase === "retry-wait" ? "2026-12-02T00:05:00.000Z" : null;
  return {
    id,
    source: "hitomi",
    galleryId: String(id),
    sourceUrl: null,
    title: `Gallery ${id}`,
    status,
    progressCurrent: 0,
    progressTotal: 1,
    speed: null,
    currentFile: null,
    bytesCurrent: 0,
    bytesTotal: 0,
    outputFormat: "cbz",
    outputPath: null,
    mergeFolder: null,
    chapterNumber: null,
    priority: 0,
    phase: null,
    errorMessage: status === "failed" ? "Boom" : null,
    errorCode,
    retryAt,
    retryCount: retryAt ? 1 : 0,
    attempt: 1,
    revision: 1,
    state: downloadState({
      status,
      errorCode,
      retryAt,
      retryCount: 1,
      progressTotal: 1,
    }),
    createdAt: "2026-12-02T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
  };
};

/** Report each download list in turn; the outcomes each report settled. */
async function downloadSettles(...reports: DownloadTask[][]) {
  const { tracker } = await harness([]);
  return reports.map((tasks) =>
    tracker
      .observeDownloads(tasks)
      .map((settle) => `${settle.task.id}:${settle.outcome}`)
  );
}

test("the first download report only sets the baseline", async () => {
  assert.deepEqual(await downloadSettles([download(1, "completed")]), [[]]);
});

test("downloads settle when they complete, fail for good or are cancelled", async () => {
  assert.deepEqual(
    await downloadSettles(
      [
        download(1, "downloading"),
        download(2, "downloading"),
        download(3, "queued"),
      ],
      [
        download(1, "completed"),
        download(2, "failed"),
        download(3, "cancelled"),
      ]
    ),
    [[], ["1:completed", "2:failed", "3:cancelled"]]
  );
});

test("a paused download or one waiting to retry has not settled", async () => {
  assert.deepEqual(
    await downloadSettles(
      [download(1, "downloading"), download(2, "downloading")],
      [download(1, "paused"), download(2, "retry-wait")],
      [download(1, "paused"), download(2, "failed")]
    ),
    [[], [], ["2:failed"]]
  );
});

test("cancelling a download that waits to retry settles it as cancelled", async () => {
  assert.deepEqual(
    await downloadSettles(
      [download(1, "retry-wait")],
      [download(1, "cancelled")]
    ),
    [[], ["1:cancelled"]]
  );
});

test("a download the user retries can settle again", async () => {
  assert.deepEqual(
    await downloadSettles(
      [download(1, "downloading")],
      [download(1, "failed")],
      [download(1, "queued")],
      [download(1, "completed")]
    ),
    [[], ["1:failed"], [], ["1:completed"]]
  );
});

test("a download first seen already settled does not settle", async () => {
  assert.deepEqual(await downloadSettles([], [download(1, "completed")]), [
    [],
    [],
  ]);
});

test("only a completed download refreshes downloads and its own import state", async () => {
  const { qc, tracker, stale } = await harness([]);
  const otherImport = queryKeys.downloadsLibrary(2);
  qc.setQueryData(otherImport, "cached");
  tracker.observeDownloads([download(1, "downloading")]);
  tracker.observeDownloads([download(1, "failed")]);
  await settled();
  assert.deepEqual(stale(), ['["better-editions","waiting"]']);

  tracker.observeDownloads([download(1, "queued")]);
  tracker.observeDownloads([download(1, "completed")]);
  await settled();
  assert.deepEqual(stale(), [
    '["home-matches"]',
    '["home-activity"]',
    '["downloads-library",1]',
    // A downloaded find leaves the Better editions list.
    '["better-editions","waiting"]',
  ]);
  assert.equal(qc.getQueryState(otherImport)?.isInvalidated, false);
});

test("a download that is queued, fails, is retried or is removed refreshes the Better editions lists, and its progress does not", async () => {
  const { qc, tracker, stale } = await harness([]);
  const lists = '["better-editions","waiting"]';
  /** What a report of these downloads makes stale, with every list fresh before it. */
  const afterReport = async (...tasks: DownloadTask[]) => {
    qc.setQueryData(queryKeys.betterEditions("waiting"), "cached");
    tracker.observeDownloads(tasks);
    await settled();
    return stale();
  };
  const other = download(9, "completed");

  assert.deepEqual(await afterReport(other), []);
  assert.deepEqual(await afterReport(other, download(1, "queued")), [lists]);
  for (const phase of ["downloading", "paused", "queued"] as const)
    assert.deepEqual(await afterReport(other, download(1, phase)), [], phase);
  assert.deepEqual(await afterReport(other, download(1, "cancelled")), [lists]);
  assert.deepEqual(await afterReport(other, download(1, "failed")), []);
  assert.deepEqual(await afterReport(other, download(1, "queued")), [lists]);
  // A download waiting to retry hides nothing until it is queued again.
  const waiting = download(1, "retry-wait");
  assert.deepEqual(await afterReport(other, waiting), [lists]);
  assert.deepEqual(await afterReport(other, download(1, "failed")), []);
  assert.deepEqual(await afterReport(other, waiting), []);
  assert.deepEqual(await afterReport(other), []);
  assert.deepEqual(await afterReport(other, download(1, "queued")), [lists]);
  assert.deepEqual(await afterReport(other), [lists]);
  // Clearing the history changes nothing about what is owned.
  assert.deepEqual(await afterReport(), []);
});

test("undo refreshes reviewed series, their ComicInfo listings and the affected shelf only", async () => {
  const running = task(15, "undo-task", "running", {
    reviews: [{ seriesId: 195, review: "approved", unlock: [] }],
  });
  running.context = { libraryId: 4, series: [] };
  const { qc, poll, stale } = await harness([running]);
  for (const id of [195, 7])
    qc.setQueryData(queryKeys.cbzSeriesFiles(id), "cached");
  await poll([{ ...running, status: "completed" }]);
  for (const key of [
    queryKeys.series(195),
    queryKeys.metadataHistory(195),
    queryKeys.librarySeries(4),
    queryKeys.librarySeries("review"),
  ])
    assert.ok(stale().includes(JSON.stringify(key)));
  for (const key of [
    queryKeys.libraries(),
    queryKeys.series(7),
    queryKeys.metadataHistory(7),
    queryKeys.librarySeries(9),
  ])
    assert.ok(!stale().includes(JSON.stringify(key)), JSON.stringify(key));
  assert.equal(
    qc.getQueryState(queryKeys.cbzSeriesFiles(195))?.isInvalidated,
    true
  );
  assert.equal(
    qc.getQueryState(queryKeys.cbzSeriesFiles(7))?.isInvalidated,
    false
  );
});
