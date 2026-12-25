import assert from "node:assert/strict";
import { test } from "node:test";
import {
  pruneLibraryMatchCache,
  selectUncheckedGalleries,
  type LibraryMatchCacheEntry,
} from "../src/lib/libraryMatchBatcher.js";
import { createdAgoIntervalMs } from "../src/lib/jobsPerf.js";
import type { DoujinSearchResult } from "../src/lib/api/doujin.js";
import type { DuplicateReport } from "../src/lib/api/downloads.js";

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

test("Load more skips earlier hits and misses after a minute but rechecks evicted galleries", () => {
  const cache = new Map<string, LibraryMatchCacheEntry>([
    ["hitomi:1", { report: null, fetchedAt: 0 }],
    ["hitomi:2", { report: makeReport(2), fetchedAt: 0 }],
  ]);
  const items = [makeGallery(1), makeGallery(2), makeGallery(3)];
  assert.deepEqual(selectUncheckedGalleries(items, cache, 61_000), [items[2]]);
  cache.delete("hitomi:1");
  assert.deepEqual(selectUncheckedGalleries(items, cache, 62_000), [
    items[0],
    items[2],
  ]);
  assert.deepEqual(selectUncheckedGalleries(items, cache, 300_000), items);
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
