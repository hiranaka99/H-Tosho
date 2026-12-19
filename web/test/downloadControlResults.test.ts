import assert from "node:assert/strict";
import { test } from "node:test";
import {
  afterAction,
  rollBackDownload,
  withoutCompletedGalleries,
  withoutHistory,
} from "../src/lib/downloadControlResults.js";
import type {
  DownloadTask,
  DownloadedGallery,
} from "../src/lib/api/downloads.js";

const task = (id: number, overrides: Partial<DownloadTask> = {}) =>
  ({
    id,
    source: "hitomi",
    galleryId: String(id),
    title: `Gallery ${id}`,
    attempt: 1,
    revision: 1,
    status: "downloading",
    phase: "downloading",
    state: { type: "downloading" },
    priority: 0,
    progressCurrent: 1,
    progressTotal: 10,
    bytesCurrent: 100,
    bytesTotal: 1000,
    speed: 5,
    currentFile: "1.webp",
    errorMessage: null,
    errorCode: null,
    retryAt: null,
    retryCount: 0,
    startedAt: "2026-10-01T10:00:00Z",
    finishedAt: null,
    ...overrides,
  }) as DownloadTask;

const completed = (id: number, finishedAt = "2026-10-01T12:00:00Z") =>
  task(id, {
    status: "completed",
    phase: null,
    state: { type: "completed" },
    finishedAt,
  });

const page = (ids: number[], total: number) => ({
  items: ids.map((id) => completed(id)),
  total,
});

test("history pages lose removed entries and later pages start where the server's will", () => {
  const data = {
    pages: [page([90, 89, 88], 103), page([87, 86, 85], 103)],
    pageParams: [100, 103],
  };
  // Removing one entry from the live window and one from the first page
  // shifts every later server offset back by the entries removed before it.
  const next = withoutHistory(data, new Set([7, 89]), 1);
  assert.deepEqual(
    next?.pages.map((p) => p.items.map((t) => t.id)),
    [
      [90, 88],
      [87, 86, 85],
    ]
  );
  assert.deepEqual(next?.pageParams, [99, 101]);
  assert.deepEqual(
    next?.pages.map((p) => p.total),
    [101, 101]
  );
  assert.equal(
    data.pages[0].items.length,
    3,
    "the cached pages are not mutated"
  );
  assert.equal(
    withoutHistory(data, new Set([7]), 0),
    data,
    "nothing loaded changed: the same data comes back"
  );
  assert.equal(withoutHistory(undefined, new Set([7]), 1), undefined);
});

test("completed galleries lose one entry per removed completed download", () => {
  const list: DownloadedGallery[] = [
    { source: "hitomi", galleryId: "1", title: "A", finishedAt: "t2" },
    { source: "hitomi", galleryId: "1", title: "A", finishedAt: "t1" },
    { source: "hitomi", galleryId: "2", title: "B", finishedAt: "t1" },
  ];
  const next = withoutCompletedGalleries(list, [
    completed(1, "t1"),
    task(2, { status: "failed", state: { type: "cancelled" } }),
  ]);
  assert.deepEqual(next, [list[0], list[2]]);
  assert.equal(
    withoutCompletedGalleries(list, [task(2)]),
    list,
    "a removal that was never completed leaves the list alone"
  );
});

test("each control moves a task to the phase the server will report", () => {
  assert.equal(afterAction(task(1), "pause")?.state.type, "paused");
  assert.equal(
    afterAction(task(1), "resume"),
    null,
    "only a paused task resumes"
  );
  const paused = task(1, { status: "paused", state: { type: "paused" } });
  assert.equal(afterAction(paused, "resume")?.state.type, "queued");
  const cancelled = afterAction(task(1), "cancel");
  assert.equal(cancelled?.state.type, "cancelled");
  assert.equal(cancelled?.errorCode, "cancelled");
  const retried = afterAction(completed(1), "retry");
  assert.equal(retried?.state.type, "queued");
  assert.equal(retried?.finishedAt, null);
  assert.equal(
    afterAction(
      task(1, { phase: "packing", state: { type: "packing" } }),
      "pause"
    ),
    null,
    "a packing download cannot stop"
  );
});

test("a rejected control restores the phase but keeps progress the server sent meanwhile", () => {
  const base = task(1);
  const optimistic = afterAction(base, "pause");
  assert.ok(optimistic);
  const ticked = { ...optimistic, progressCurrent: 4, revision: 2 };
  const restored = rollBackDownload(ticked, optimistic, base);
  assert.equal(restored.state.type, "downloading");
  assert.equal(restored.status, "downloading");
  assert.equal(restored.progressCurrent, 4);

  const fromServer = task(1, {
    revision: 3,
    status: "failed",
    state: { type: "failed" },
  });
  assert.equal(
    rollBackDownload(fromServer, optimistic, base),
    fromServer,
    "a phase the server reported since stays"
  );
});
