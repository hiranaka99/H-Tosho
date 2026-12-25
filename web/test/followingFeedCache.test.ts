import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryKey } from "@tanstack/react-query";
import {
  followersOf,
  reviewedFeeds,
} from "../src/pages/downloader/followingFeedCache.js";
import { queryKeys } from "../src/lib/queryKeys.js";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../server/src/contracts/following.js";

const find = (n: number, extra: Partial<WatchedNewGallery> = {}) =>
  ({
    source: "hitomi",
    galleryId: String(n),
    title: `Find ${n}`,
    query: "artist:a",
    watchLabel: "artist:a",
    watchRemoved: false,
    foundAt: "2026-12-01T00:00:00Z",
    searchId: 1,
    artists: [],
    reviewedAt: null,
    ...extra,
  }) satisfies WatchedNewGallery;

const WATCHES: WatchedGalleryFeed["watches"] = [
  {
    id: 1,
    query: "artist:a",
    source: "hitomi",
    watchLabel: "artist:a",
    removed: false,
  },
  {
    id: 2,
    query: "artist:b",
    source: "hitomi",
    watchLabel: "artist:b",
    removed: false,
  },
];

const feed = (
  items: WatchedNewGallery[],
  total: number,
  counts: Partial<WatchedGalleryFeed> = {}
): WatchedGalleryFeed => ({
  items,
  total,
  inboxCount: total,
  historyCount: 40,
  betterEditionCount: 1,
  watches: WATCHES,
  ...counts,
});

const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => find(from + i));
const inbox = { view: "inbox" } as const;
const ids = (data: WatchedGalleryFeed | undefined) =>
  data?.items.map((item) => Number(item.galleryId));
const after = (
  changed: [QueryKey, WatchedGalleryFeed][],
  key: QueryKey
): WatchedGalleryFeed | undefined =>
  changed.find(([k]) => JSON.stringify(k) === JSON.stringify(key))?.[1];

void test("a dismissal shifts later cached pages up and counts everywhere", () => {
  const page1 = queryKeys.followingFeed(inbox, 1);
  const page2 = queryKeys.followingFeed(inbox, 2);
  const home = queryKeys.watchedGalleryFeed("home");
  const count = queryKeys.watchedGalleryFeed("inbox-count");
  const entries = [
    [page1, feed(range(0, 12), 30)],
    [page2, feed(range(12, 24), 30)],
    [home, feed(range(0, 4), 30)],
    [count, feed(range(0, 1), 30)],
  ] as const;
  const changed = reviewedFeeds(entries, {
    finds: [find(2)],
    reviewed: true,
    reviewedAt: "2026-12-03T00:00:00Z",
    followers: new Map(),
  });
  assert.deepEqual(
    ids(after(changed, page1)),
    [0, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  );
  // Page 3 isn't cached, so page 2 ends one short until it is refetched.
  assert.deepEqual(ids(after(changed, page2)), ids(feed(range(13, 24), 0)));
  assert.deepEqual(ids(after(changed, home)), [0, 1, 3]);
  for (const key of [page1, page2, home, count]) {
    assert.equal(after(changed, key)?.inboxCount, 29);
    assert.equal(after(changed, key)?.total, 29);
  }
  assert.equal(after(changed, count)?.items.length, 1);
});

void test("undo puts a find back where it was, even among finds found together", () => {
  const page1 = queryKeys.followingFeed(inbox, 1);
  const page2 = queryKeys.followingFeed(inbox, 2);
  const entries = [
    [page1, feed(range(0, 12), 30)],
    [page2, feed(range(12, 24), 30)],
  ] as const;
  const followers = followersOf(entries, [find(11)]);
  const dismissed = reviewedFeeds(entries, {
    finds: [find(11)],
    reviewed: true,
    reviewedAt: "2026-12-03T00:00:00Z",
    followers,
  });
  const restored = reviewedFeeds(dismissed, {
    finds: [find(11)],
    reviewed: false,
    reviewedAt: "2026-12-03T00:00:00Z",
    followers,
  });
  assert.deepEqual(ids(after(restored, page1)), ids(entries[0][1]));
  assert.deepEqual(ids(after(restored, page2)), ids(entries[1][1]));
  assert.equal(after(restored, page1)?.inboxCount, 30);
});

void test("filtered pages and All finds follow the find's watch", () => {
  const own = queryKeys.followingFeed({ view: "inbox", searchId: 1 }, 1);
  const other = queryKeys.followingFeed({ view: "inbox", searchId: 2 }, 1);
  const history = queryKeys.followingFeed({ view: "history" }, 1);
  const better = find(50, { betterEditionOf: { title: "Owned" } });
  const entries = [
    [own, feed([find(1)], 5)],
    [other, feed([find(9, { searchId: 2 })], 3)],
    [history, feed([find(1), better], 40, { inboxCount: 8 })],
  ] as const;
  // A find off every cached page still leaves its watch's count.
  const changed = reviewedFeeds(entries, {
    finds: [better],
    reviewed: true,
    reviewedAt: "2026-12-03T00:00:00Z",
    followers: new Map(),
  });
  assert.equal(after(changed, own)?.inboxCount, 4);
  assert.equal(after(changed, own)?.betterEditionCount, 0);
  assert.equal(after(changed, other), undefined);
  const all = after(changed, history);
  assert.equal(all?.total, 40);
  assert.equal(all?.inboxCount, 7);
  assert.equal(all?.items[1].reviewedAt, "2026-12-03T00:00:00Z");
});
