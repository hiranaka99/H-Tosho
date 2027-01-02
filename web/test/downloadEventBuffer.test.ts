import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyTaskUpdates,
  mergeDownloadSnapshot,
} from "../src/lib/downloadEventBuffer.js";
import type { DownloadTask } from "../src/lib/api/downloads.js";
import { downloadTask } from "./e2e/fixtures.js";
import { isProgressOnlyUpdate } from "../../server/src/contracts/downloads.js";

const task = (overrides: Partial<DownloadTask> = {}) =>
  downloadTask({
    id: 1,
    galleryId: "1",
    phase: "downloading",
    progressCurrent: 1,
    progressTotal: 10,
    bytesCurrent: 100,
    bytesTotal: 1000,
    speed: 5,
    currentFile: "1.webp",
    title: "A",
    ...overrides,
  });

test("byte/page ticks are progress-only; status, phase and state changes are not", () => {
  const base = task();
  assert.equal(
    isProgressOnlyUpdate(
      base,
      task({
        revision: 2,
        progressCurrent: 2,
        bytesCurrent: 200,
        speed: 9,
        currentFile: "2.webp",
      })
    ),
    true
  );
  assert.equal(
    isProgressOnlyUpdate(
      base,
      task({ revision: 2, state: { type: "downloading" } })
    ),
    true
  );
  assert.equal(
    isProgressOnlyUpdate(
      base,
      task({ revision: 2, status: "paused", state: { type: "paused" } })
    ),
    false
  );
  assert.equal(
    isProgressOnlyUpdate(
      base,
      task({ revision: 2, phase: "packing", state: { type: "packing" } })
    ),
    false
  );
  assert.equal(
    isProgressOnlyUpdate(base, task({ revision: 2, errorMessage: "boom" })),
    false
  );
  assert.equal(
    isProgressOnlyUpdate(undefined, base),
    false,
    "a task the cache has never seen flushes immediately"
  );
});

test("applyTaskUpdates skips stale frames entirely and copies only on real changes", () => {
  const current = task({ revision: 5 });
  const list = [current, task({ id: 2 })];
  assert.equal(
    applyTaskUpdates(list, [task({ revision: 4 })]),
    undefined,
    "stale revision is a no-op"
  );
  const fresh = task({ revision: 6, progressCurrent: 3 });
  const next = applyTaskUpdates(list, [fresh]);
  assert.ok(next && next !== list);
  assert.equal(next[0], fresh);
  assert.equal(next[1], list[1]);
  assert.equal(list[0], current, "the cached list is never mutated");
  const added = applyTaskUpdates(list, [task({ id: 3 })]);
  assert.deepEqual(
    added?.map((t) => t.id),
    [3, 1, 2]
  );
});

test("mergeDownloadSnapshot keeps the cached list identity when nothing changed", () => {
  const list = [task({ revision: 5 }), task({ id: 2 })];
  assert.equal(
    mergeDownloadSnapshot(
      list,
      [task({ revision: 5 }), task({ id: 2, revision: 1 })].map((t, i) =>
        i === 0 ? list[0] : t
      )
    ),
    list
  );
  assert.equal(
    mergeDownloadSnapshot(list, [
      task({ revision: 4 }),
      task({ id: 2, revision: 0 }),
    ]),
    list,
    "older snapshot rows keep the newer cached ones"
  );
  const removed = mergeDownloadSnapshot(list, [list[0]]);
  assert.notEqual(removed, list);
  assert.equal(removed.length, 1);
});

test("a progress-only tick updates progress without undoing a phase the server has not reported yet", () => {
  // The user paused while a tick was already on its way: the tick carries only
  // progress, so the Download Phase on screen must wait for the real frame.
  const paused = task({
    revision: 5,
    status: "paused",
    phase: null,
    state: { type: "paused" },
  });
  const tick = task({ revision: 6, progressCurrent: 4, bytesCurrent: 400 });
  const next = applyTaskUpdates([paused], [tick], new Set([tick.id]));
  assert.equal(next?.[0].state.type, "paused");
  assert.equal(next?.[0].status, "paused");
  assert.equal(next?.[0].progressCurrent, 4);
  assert.equal(next?.[0].bytesCurrent, 400);
  assert.equal(next?.[0].revision, 6);

  const confirmed = task({
    revision: 7,
    status: "downloading",
    state: { type: "downloading" },
  });
  assert.equal(
    applyTaskUpdates(next, [confirmed])?.[0],
    confirmed,
    "a frame that changes the phase is the server's word and replaces it"
  );
});

test("late polls and events cannot overwrite a newer snapshot or a new attempt", () => {
  const newest = task({
    attempt: 2,
    revision: 8,
    currentFile: "Arbitrary translated display label",
  });
  assert.equal(
    mergeDownloadSnapshot([newest], [task({ attempt: 2, revision: 7 })])[0],
    newest
  );
  assert.equal(
    mergeDownloadSnapshot([newest], [task({ attempt: 1, revision: 999 })])[0],
    newest
  );
  const retry = task({ attempt: 3, revision: 1 });
  assert.equal(mergeDownloadSnapshot([newest], [retry])[0], retry);
  const completed = task({ attempt: 2, revision: 9, status: "completed" });
  assert.equal(mergeDownloadSnapshot([newest], [completed])[0], completed);
});
