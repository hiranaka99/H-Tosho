import assert from "node:assert/strict";
import { test } from "node:test";
import {
  feedWith,
  feedWithout,
  matchesWith,
  matchesWithout,
  updatesWith,
  updatesWithout,
} from "../src/pages/home/optimistic.js";
import type {
  HomeMatches,
  HomeUpdates,
  MatchSuggestion,
  MatchUpdate,
} from "../src/lib/api/home.js";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../server/src/contracts/following.js";

const suggestion = (
  seriesId: number,
  name: string,
  score: number
): MatchSuggestion => ({
  seriesId,
  name,
  libraryId: 1,
  libraryName: "Manga",
  cover: null,
  checkedAt: "2026-11-15T09:00:00Z",
  candidate: {
    providerId: "anilist",
    providerSeriesId: String(seriesId),
    title: name,
    type: "MANGA",
    score,
  },
});
const matches = (items: MatchSuggestion[]): HomeMatches => ({
  items,
  configured: true,
  scan: null,
});
const names = (list: { name: string }[]) => list.map((item) => item.name);

test("a rejected suggestion leaves the list, and Undo puts it back in the server's order", () => {
  const a = suggestion(1, "Alpha", 0.9),
    b = suggestion(2, "Beta", 0.95),
    c = suggestion(3, "Gamma", 0.9);
  const before = matches([b, a, c]);
  const after = matchesWithout(before, [a]);
  assert.deepEqual(names(after.items), ["Beta", "Gamma"]);
  assert.equal(after.scan, before.scan);
  assert.deepEqual(names(matchesWith(after, [a]).items), [
    "Beta",
    "Alpha",
    "Gamma",
  ]);
  assert.equal(
    matchesWith(before, [a]).items.length,
    3,
    "restoring an item already listed never duplicates it"
  );
});

const update = (
  seriesId: number,
  name: string,
  detectedAt: string
): MatchUpdate => ({
  seriesId,
  name,
  libraryId: 1,
  libraryName: "Manga",
  cover: null,
  providerId: "anilist",
  providerSeriesId: String(seriesId),
  candidateTitle: name,
  candidateCoverUrl: null,
  score: 0.9,
  changes: [{ field: "status", summary: "Status: Ongoing → Completed" }],
  detectedAt,
  checkedAt: detectedAt,
});

test("a dismissed provider update leaves the list and returns newest first", () => {
  const older = update(1, "Older", "2026-11-14T09:00:00Z"),
    newer = update(2, "Newer", "2026-11-15T09:00:00Z");
  const before: HomeUpdates = {
    items: [newer, older],
    configured: true,
    refresh: null,
  };
  const after = updatesWithout(before, [newer]);
  assert.deepEqual(names(after.items), ["Older"]);
  assert.deepEqual(names(updatesWith(after, [newer]).items), [
    "Newer",
    "Older",
  ]);
});

const find = (galleryId: string, foundAt: string): WatchedNewGallery => ({
  source: "hitomi",
  galleryId,
  title: `Find ${galleryId}`,
  query: "artist:x",
  watchLabel: "X",
  watchRemoved: false,
  foundAt,
  searchId: 1,
  artists: [],
  reviewedAt: null,
});
const feed = (items: WatchedNewGallery[], inboxCount: number) =>
  ({
    items,
    total: inboxCount,
    inboxCount,
    historyCount: 9,
    betterEditionCount: 0,
    watches: [],
  }) satisfies WatchedGalleryFeed;

test("dismissed finds leave the inbox and its count; restoring returns them in order within the page", () => {
  const first = find("1", "2026-11-15T09:00:00Z"),
    second = find("2", "2026-11-14T09:00:00Z"),
    third = find("3", "2026-11-13T09:00:00Z");
  const before = feed([first, second, third], 7);
  const after = feedWithout(before, [first, third]);
  assert.deepEqual(
    after.items.map((item) => item.galleryId),
    ["2"]
  );
  assert.equal(after.inboxCount, 5);
  assert.equal(after.total, 5);
  assert.equal(after.historyCount, 9);
  const restored = feedWith(after, [third, first], 2);
  assert.deepEqual(
    restored.items.map((item) => item.galleryId),
    ["1", "2"],
    "the page keeps its size; the rest wait in Following"
  );
  assert.equal(restored.inboxCount, 7);
  assert.equal(
    feedWithout(after, [first]).inboxCount,
    5,
    "a find that is not listed changes no count"
  );
  assert.equal(feedWith(before, [first], 4).inboxCount, 7);
});
