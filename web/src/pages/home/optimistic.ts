import type { MatchSuggestion, MatchUpdate } from "../../lib/api/home";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../../../server/src/contracts/following";
import {
  withoutFinds,
  withRestoredFinds,
} from "../downloader/followingFeedCache";

/**
 * How Home's cached lists change the moment the user triages an item, before
 * the server confirms. Each change has an inverse, so a failed request can
 * undo exactly its own change. Restored items go back where the server lists
 * them, so the next refetch does not reorder the list.
 */

function without<T>(
  list: readonly T[],
  removed: readonly T[],
  keyOf: (item: T) => string
): T[] {
  const keys = new Set(removed.map(keyOf));
  return list.filter((item) => !keys.has(keyOf(item)));
}

function withAdded<T>(
  list: readonly T[],
  added: readonly T[],
  keyOf: (item: T) => string,
  compare: (a: T, b: T) => number
): T[] {
  const present = new Set(list.map(keyOf));
  const missing = added.filter((item) => !present.has(keyOf(item)));
  return missing.length ? [...list, ...missing].toSorted(compare) : [...list];
}

interface SeriesItem {
  seriesId: number;
}
export const seriesKey = (item: SeriesItem) => String(item.seriesId);

export const itemsWithout = <
  TItem extends SeriesItem,
  TData extends { items: TItem[] },
>(
  data: TData,
  removed: readonly TItem[]
): TData => ({ ...data, items: without(data.items, removed, seriesKey) });

/** Restored items rejoin the list in `compare` order, the server's own. */
export const itemsWith = <
  TItem extends SeriesItem,
  TData extends { items: TItem[] },
>(
  data: TData,
  restored: readonly TItem[],
  compare: (a: TItem, b: TItem) => number
): TData => ({
  ...data,
  items: withAdded(data.items, restored, seriesKey, compare),
});

/** The order `GET /home/matches` lists suggestions in. */
export const compareMatches = (a: MatchSuggestion, b: MatchSuggestion) =>
  b.candidate.score - a.candidate.score || a.name.localeCompare(b.name);

/** The order `GET /home/updates` lists provider updates in. */
export const compareUpdates = (a: MatchUpdate, b: MatchUpdate) =>
  b.detectedAt.localeCompare(a.detectedAt) || a.name.localeCompare(b.name);

/** Dismissed finds leave the inbox page, and its counts, at once. */
export function feedWithout(
  feed: WatchedGalleryFeed,
  removed: readonly WatchedNewGallery[]
): WatchedGalleryFeed {
  const items = withoutFinds(feed.items, removed);
  const gone = feed.items.length - items.length;
  return {
    ...feed,
    items,
    total: Math.max(0, feed.total - gone),
    inboxCount: Math.max(0, feed.inboxCount - gone),
  };
}

/** Restored finds rejoin the inbox; the page keeps at most `limit` of them. */
export function feedWith(
  feed: WatchedGalleryFeed,
  restored: readonly WatchedNewGallery[],
  limit: number
): WatchedGalleryFeed {
  const items = withRestoredFinds(feed.items, restored);
  const returning = items.length - feed.items.length;
  return {
    ...feed,
    items: items.slice(0, limit),
    total: feed.total + returning,
    inboxCount: feed.inboxCount + returning,
  };
}
