import assert from "node:assert/strict";
import { test } from "node:test";
import type { Job } from "../src/lib/api/jobs.js";
import { createSeriesCovers } from "../src/lib/jobSeries.js";

function makeJob(overrides: Partial<Job>): Job {
  return {
    id: 1,
    type: "scan-downloaded",
    payload: {},
    status: "completed",
    progressCurrent: 0,
    progressTotal: 0,
    result: null,
    errorMessage: null,
    createdAt: "2026-11-28 08:00:00",
    startedAt: "2026-11-28 08:00:00",
    finishedAt: "2026-11-28 08:05:00",
    dismissedAt: null,
    ...overrides,
  };
}

const evening = { id: 12, name: "Evening collection" };
const anthology = { id: 11, name: "Summer anthology" };

test("Tasks for the same series share one cacheable cover URL", () => {
  const covers = createSeriesCovers("session-a");
  const coverUrl = covers.observe([
    makeJob({ id: 2, context: { series: [evening] } }),
    makeJob({
      id: 1,
      type: "edit-comicinfo",
      finishedAt: "2026-11-27 10:00:00",
      context: { series: [evening] },
    }),
  ]);
  assert.equal(coverUrl(evening.id), "/api/kavita/series/12/cover?v=session-a");
});

test("a Task's status transitions keep its cover URL", () => {
  const covers = createSeriesCovers("session-a");
  const queued = makeJob({
    id: 3,
    type: "sync-series",
    status: "queued",
    startedAt: null,
    finishedAt: null,
    context: { series: [evening] },
  });
  const before = covers.observe([queued])(evening.id);
  const running = covers.observe([
    { ...queued, status: "running", startedAt: "2026-11-28 09:00:00" },
  ])(evening.id);
  const done = covers.observe([
    makeJob({ id: 4, status: "completed", context: { series: [evening] } }),
    { ...queued, status: "running", startedAt: "2026-11-28 09:00:00" },
  ])(evening.id);
  assert.equal(running, before);
  assert.equal(done, before);
});

test("a cover-changing Task refreshes its series' covers when it Settles, and only theirs", () => {
  const covers = createSeriesCovers("session-a");
  const sync = makeJob({
    id: 5,
    type: "sync-series",
    status: "running",
    finishedAt: null,
    payload: { seriesIds: [evening.id] },
    context: { series: [evening] },
  });
  const other = makeJob({ id: 4, context: { series: [anthology] } });
  const before = covers.observe([sync, other]);
  const after = covers.observe([
    { ...sync, status: "completed", finishedAt: "2026-11-28 09:30:00" },
    other,
  ]);
  assert.notEqual(after(evening.id), before(evening.id));
  assert.equal(after(anthology.id), before(anthology.id));
});

test("a refreshed cover stays refreshed after its Task leaves the list", () => {
  const covers = createSeriesCovers("session-a");
  const initial = covers.observe([])(evening.id);
  const refreshed = covers.observe([
    makeJob({
      id: 6,
      type: "apply-series",
      payload: { seriesId: evening.id },
      finishedAt: "2026-11-28 09:30:00",
    }),
  ])(evening.id);
  const later = covers.observe([])(evening.id);
  assert.notEqual(refreshed, initial);
  assert.equal(later, refreshed);
});

test("polls that change nothing about covers return the same lookup", () => {
  const covers = createSeriesCovers("session-a");
  const job = makeJob({ id: 7, context: { series: [evening] } });
  const first = covers.observe([job]);
  const second = covers.observe([{ ...job, progressCurrent: 1 }]);
  assert.equal(second, first);
});

test("a cover-changing Task with a sampled series list refreshes every series' cover when it Settles", () => {
  const covers = createSeriesCovers("session-a");
  const sampled = makeJob({
    id: 8,
    type: "match-unmatched",
    status: "running",
    finishedAt: null,
    context: { series: [evening], seriesCount: 40 },
  });
  const other = makeJob({ id: 4, context: { series: [anthology] } });
  const before = covers.observe([sampled, other]);
  const after = covers.observe([
    { ...sampled, status: "completed", finishedAt: "2026-11-28 09:30:00" },
    other,
  ]);
  assert.notEqual(after(evening.id), before(evening.id));
  assert.notEqual(after(anthology.id), before(anthology.id));
  assert.notEqual(after(99), before(99));
  assert.equal(
    covers.observe([
      { ...sampled, status: "completed", finishedAt: "2026-11-28 09:30:00" },
    ]),
    after
  );
});

test("a later per-series refresh still wins over an earlier sampled one", () => {
  const covers = createSeriesCovers("session-a");
  const library = covers.observe([
    makeJob({
      id: 9,
      type: "match-unmatched",
      finishedAt: "2026-11-28 09:00:00",
      context: { series: [evening], seriesCount: 40 },
    }),
  ]);
  const synced = covers.observe([
    makeJob({
      id: 10,
      type: "sync-series",
      finishedAt: "2026-11-28 10:00:00",
      context: { series: [anthology] },
    }),
  ]);
  assert.notEqual(synced(anthology.id), library(anthology.id));
  assert.equal(synced(evening.id), library(evening.id));
});
