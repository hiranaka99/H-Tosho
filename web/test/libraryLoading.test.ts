import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isIdentifyCurrentLoading,
  shouldEnableIdentify,
} from "../src/lib/identifyGating.js";
import {
  LIBRARY_MATCH_CHUNK,
  pruneLibraryMatchCache,
  selectUncheckedGalleries,
  type LibraryMatchCacheEntry,
} from "../src/lib/libraryMatchBatcher.js";
import { createdAgoIntervalMs, getJobHaystack } from "../src/lib/jobsPerf.js";
import type { DoujinSearchResult } from "../src/lib/api/doujin.js";
import type { DuplicateReport } from "../src/lib/api/downloads.js";
import type { Job } from "../src/lib/api/jobs.js";

function makeGallery(id: number): DoujinSearchResult {
  return {
    source: "hitomi",
    galleryId: String(id),
    title: `Gallery ${id}`,
    tags: [],
    artists: [],
  };
}

function makeReport(id: number): DuplicateReport {
  return {
    source: "hitomi",
    galleryId: String(id),
    title: `Gallery ${id}`,
    matches: [],
  };
}

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 1,
    type: "match-unmatched",
    payload: {},
    status: "completed",
    progressCurrent: 0,
    progressTotal: 0,
    errorMessage: null,
    createdAt: "2026-01-01 00:00:00",
    startedAt: null,
    finishedAt: null,
    ...overrides,
  } as Job;
}

test("shouldEnableIdentify gates autoReview and initialCandidate flows until candidates are requested", () => {
  const nothing = {
    browseArtists: false,
    selected: false,
    hasInitialCandidate: false,
    autoReview: false,
    hasMatch: false,
    currentError: false,
    autoReviewDone: false,
  };
  const matched = { autoReview: true, hasMatch: true };
  const cases: [string, Partial<typeof nothing>, boolean][] = [
    ["browsing artists", { browseArtists: true }, false],
    [
      "reviewing the candidate from Home",
      { hasInitialCandidate: true, selected: true },
      false,
    ],
    [
      "back to matches from that candidate",
      { hasInitialCandidate: true },
      true,
    ],
    ["matched, before the series metadata arrives", matched, false],
    [
      "viewing the matched candidate",
      { ...matched, autoReviewDone: true, selected: true },
      false,
    ],
    [
      "back to matches from the matched candidate",
      { ...matched, autoReviewDone: true },
      true,
    ],
    [
      "the current metadata failed to load",
      { ...matched, currentError: true },
      true,
    ],
    ["an unmatched series", { autoReview: true }, true],
  ];
  for (const [reason, flags, expected] of cases)
    assert.equal(
      shouldEnableIdentify({ ...nothing, ...flags }),
      expected,
      reason
    );
});

test("isIdentifyCurrentLoading stays false during background refetch with data, but true on initial load or retry after error", () => {
  assert.equal(
    isIdentifyCurrentLoading({
      isPending: true,
      isFetching: true,
      hasData: false,
    }),
    true
  );
  assert.equal(
    isIdentifyCurrentLoading({
      isPending: false,
      isFetching: true,
      hasData: true,
    }),
    false
  );
  assert.equal(
    isIdentifyCurrentLoading({
      isPending: false,
      isFetching: true,
      hasData: false,
    }),
    true
  );
  assert.equal(
    isIdentifyCurrentLoading({
      isPending: false,
      isFetching: false,
      hasData: true,
    }),
    false
  );
});

test("selectUncheckedGalleries deduplicates, respects TTL, and chunks to LIBRARY_MATCH_CHUNK", () => {
  const now = 1_000_000;
  const cache = new Map<string, LibraryMatchCacheEntry>([
    ["hitomi:1", { report: null, fetchedAt: now - 5_000 }],
    ["hitomi:2", { report: makeReport(2), fetchedAt: now - 30_000 }],
  ]);
  const items = [
    makeGallery(1),
    makeGallery(1),
    makeGallery(2),
    makeGallery(3),
    makeGallery(3),
  ];
  const chunks = selectUncheckedGalleries(items, cache, now, 30_000);
  assert.equal(chunks.length, 1);
  assert.deepEqual(
    chunks[0].map((g) => g.galleryId),
    ["2", "3"]
  );

  const many = Array.from({ length: LIBRARY_MATCH_CHUNK + 5 }, (_, i) =>
    makeGallery(i + 10)
  );
  const batched = selectUncheckedGalleries(many, new Map(), now, 60_000);
  assert.equal(batched.length, 2);
  assert.equal(batched[0].length, LIBRARY_MATCH_CHUNK);
  assert.equal(batched[1].length, 5);
});

test("Load more skips earlier hits and misses after a minute but rechecks evicted galleries", () => {
  const cache = new Map<string, LibraryMatchCacheEntry>([
    ["hitomi:1", { report: null, fetchedAt: 0 }],
    ["hitomi:2", { report: makeReport(2), fetchedAt: 0 }],
  ]);
  const items = [makeGallery(1), makeGallery(2), makeGallery(3)];
  assert.deepEqual(selectUncheckedGalleries(items, cache, 61_000), [
    [items[2]],
  ]);
  cache.delete("hitomi:1");
  assert.deepEqual(selectUncheckedGalleries(items, cache, 62_000), [
    [items[0], items[2]],
  ]);
  assert.deepEqual(selectUncheckedGalleries(items, cache, 300_000), [items]);
});

test("pruneLibraryMatchCache evicts oldest entries first", () => {
  const cache = new Map<string, LibraryMatchCacheEntry>([
    ["hitomi:1", { report: null, fetchedAt: 10 }],
    ["hitomi:2", { report: null, fetchedAt: 20 }],
    ["hitomi:3", { report: null, fetchedAt: 30 }],
  ]);
  pruneLibraryMatchCache(cache, 2);
  assert.deepEqual([...cache.keys()], ["hitomi:2", "hitomi:3"]);
});

test("createdAgoIntervalMs returns age-tiered clock cadence or null for static dates", () => {
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  assert.equal(
    createdAgoIntervalMs(new Date(now - 20_000).toISOString(), now),
    10_000
  );
  assert.equal(
    createdAgoIntervalMs(new Date(now - 10 * 60_000).toISOString(), now),
    60_000
  );
  assert.equal(
    createdAgoIntervalMs(new Date(now - 5 * 3_600_000).toISOString(), now),
    300_000
  );
  assert.equal(
    createdAgoIntervalMs(new Date(now - 2 * 86_400_000).toISOString(), now),
    null
  );
  assert.equal(createdAgoIntervalMs(null, now), null);
  assert.equal(createdAgoIntervalMs("not-a-date", now), null);
});

test("getJobHaystack memoizes per Job object reference and recomputes for a new reference", () => {
  let calls = 0;
  const builder = (job: Job) => {
    calls++;
    return `Job ${job.id} MixedCase`;
  };
  const j1 = makeJob({ id: 42 });
  assert.equal(getJobHaystack(j1, builder), "job 42 mixedcase");
  assert.equal(getJobHaystack(j1, builder), "job 42 mixedcase");
  assert.equal(calls, 1);

  const j2 = makeJob({ id: 42 });
  assert.equal(getJobHaystack(j2, builder), "job 42 mixedcase");
  assert.equal(calls, 2);
});
