import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activitySeriesId,
  formatFollowingMeta,
  friendlyActivityError,
  liveTask,
  queuedTask,
} from "../src/pages/home/helpers.js";
import type { Job } from "../src/lib/api/jobs.js";

test("friendlyActivityError translates technical sync failures into plain language", () => {
  assert.equal(
    friendlyActivityError(
      "Kavita returned HTTP 502 while applying ComicInfo metadata"
    ),
    "Kavita didn't respond while saving metadata."
  );
  assert.equal(
    friendlyActivityError("401 Unauthorized: invalid API key"),
    "Kavita rejected the saved Auth Key."
  );
  assert.equal(
    friendlyActivityError("Series 42 not found (404)"),
    "Kavita could not find this series."
  );
  assert.equal(
    friendlyActivityError("EACCES writing ComicInfo.xml in archive"),
    "Could not update the archive metadata on disk."
  );
  assert.equal(friendlyActivityError(null), "Metadata sync did not finish.");
  assert.equal(
    friendlyActivityError("Unexpected provider limit reached...  "),
    "Unexpected provider limit reached."
  );
});

test("friendlyActivityError reads the HTTP status, not series or volume IDs that look like one", () => {
  // Kavita client errors name the series in the action and sometimes the path.
  for (const id of [401, 403, 404, 502, 503, 504]) {
    for (const detail of [
      `metadata: Update series ${id} metadata failed at http://kavita:5000/api/Series/metadata: HTTP 500 - Object reference not set to an instance of an object.`,
      `metadata: Get series ${id} failed at http://kavita:5000/api/Series/${id}: HTTP 500.`,
      `Update volume ${id} cover failed at http://kavita:5000/api/Upload/volume: HTTP 400 - Invalid image.`,
    ]) {
      assert.equal(
        friendlyActivityError(detail),
        detail,
        `id ${id} was read as a status`
      );
    }
  }
  // The real status still decides, wherever the id sits.
  assert.equal(
    friendlyActivityError(
      "metadata: Update series 12 metadata failed at http://kavita:5000/api/Series/metadata: HTTP 503."
    ),
    "Kavita didn't respond while saving metadata."
  );
  assert.equal(
    friendlyActivityError(
      "metadata: Get series 503 failed at http://kavita:5000/api/Series/503: HTTP 404. Check that the Base URL points to the Kavita server root (do not include /api)."
    ),
    "Kavita could not find this series."
  );
  assert.equal(
    friendlyActivityError(
      "metadata: Update series 404 metadata failed at http://kavita:5000/api/Series/metadata: HTTP 401. Check that the Kavita Auth Key is valid and belongs to an admin user."
    ),
    "Kavita rejected the saved Auth Key."
  );
});

test("activitySeriesId extracts valid series IDs from library links", () => {
  assert.equal(activitySeriesId("/libraries?series=103"), 103);
  assert.equal(activitySeriesId("/libraries?series=11&action=identify"), 11);
  assert.equal(activitySeriesId("/libraries?series=0"), null);
  assert.equal(activitySeriesId("/downloader?tab=downloads"), null);
});

test("formatFollowingMeta deduplicates artist-matching watch labels and handles missing values", () => {
  assert.equal(
    formatFollowingMeta({
      artists: ["Haruki Amanome"],
      pageCount: 36,
      label: "artist:haruki_amanome",
    }),
    "Haruki Amanome · 36 pages"
  );
  assert.equal(
    formatFollowingMeta({
      artists: ["Nanami Kurose"],
      pageCount: 44,
      label: "Nanami Kurose",
    }),
    "Nanami Kurose · 44 pages"
  );
  assert.equal(
    formatFollowingMeta({
      artists: ["Ren Takamori"],
      pageCount: 28,
      label: "tag:slice_of_life",
    }),
    "Ren Takamori · 28 pages · From slice of life"
  );
  assert.equal(
    formatFollowingMeta({
      artists: [],
      pageCount: 20,
      label: "Another Artist",
    }),
    "20 pages · From Another Artist"
  );
});

const task = (
  id: number,
  status: Job["status"],
  type = "scan-matchable",
  progressCurrent = 0
): Job => ({
  id,
  type,
  payload: {},
  status,
  progressCurrent,
  progressTotal: 10,
  result: null,
  errorMessage: null,
  createdAt: "2026-11-15T09:00:00Z",
  dismissedAt: null,
});
const scanTypes = ["scan-matchable", "scan-downloaded"] as const;

test("liveTask follows the polled Task list for progress, and settles once either source has", () => {
  const known = task(5, "queued");
  assert.equal(liveTask([], scanTypes, known), known, "not polled yet");
  assert.equal(liveTask(undefined, scanTypes, null), null);
  const running = task(5, "running", "scan-matchable", 4);
  assert.equal(liveTask([running], scanTypes, known), running);
  const settled = task(5, "cancelled");
  assert.equal(
    liveTask([running], scanTypes, settled),
    settled,
    "a settled reply wins over a Task list that has not caught up"
  );
  assert.equal(liveTask([settled], scanTypes, running), settled);
});

test("liveTask shows a newer active Task of the same kind started elsewhere", () => {
  const old = task(5, "completed");
  const daily = task(9, "running", "scan-downloaded");
  const other = task(12, "running", "sync-series");
  assert.equal(liveTask([other, daily, old], scanTypes, old), daily);
  assert.equal(liveTask([other], scanTypes, null), null);
  assert.equal(
    liveTask([task(3, "running")], scanTypes, old),
    old,
    "an older Task never replaces the one Home was given"
  );
});

test("queuedTask seeds a queued Task from the enqueue reply, keeping one already known", () => {
  const seeded = queuedTask(21, "scan-matchable", null);
  assert.equal(seeded.id, 21);
  assert.equal(seeded.status, "queued");
  assert.equal(seeded.type, "scan-matchable");
  const running = task(21, "running");
  assert.equal(queuedTask(21, "scan-matchable", running), running);
  assert.equal(queuedTask(22, "scan-matchable", running).status, "queued");
});
