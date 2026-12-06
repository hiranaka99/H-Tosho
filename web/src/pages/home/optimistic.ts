import type {
  HomeMatches,
  HomeUpdates,
  MatchSuggestion,
  MatchUpdate,
} from "../../lib/api";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../../../server/src/contracts/following";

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

export const seriesKey = (item: { seriesId: number }) => String(item.seriesId);

/** The order `GET /home/matches` lists suggestions in. */
const compareMatches = (a: MatchSuggestion, b: MatchSuggestion) =>
  b.candidate.score - a.candidate.score || a.name.localeCompare(b.name);

export const matchesWithout = (
  data: HomeMatches,
  removed: readonly MatchSuggestion[]
): HomeMatches => ({ ...data, items: without(data.items, removed, seriesKey) });

export const matchesWith = (
  data: HomeMatches,
  restored: readonly MatchSuggestion[]
): HomeMatches => ({
  ...data,
  items: withAdded(data.items, restored, seriesKey, compareMatches),
});

/** The order `GET /home/updates` lists provider updates in. */
const compareUpdates = (a: MatchUpdate, b: MatchUpdate) =>
  b.detectedAt.localeCompare(a.detectedAt) || a.name.localeCompare(b.name);

export const updatesWithout = (
  data: HomeUpdates,
  removed: readonly MatchUpdate[]
): HomeUpdates => ({ ...data, items: without(data.items, removed, seriesKey) });

export const updatesWith = (
  data: HomeUpdates,
  restored: readonly MatchUpdate[]
): HomeUpdates => ({
  ...data,
  items: withAdded(data.items, restored, seriesKey, compareUpdates),
});

export const findKey = (item: { source: string; galleryId: string }) =>
  `${item.source}:${item.galleryId}`;

/** The order the Following feed lists finds in: newest first. */
const compareFinds = (a: WatchedNewGallery, b: WatchedNewGallery) =>
  b.foundAt.localeCompare(a.foundAt);

/** Dismissed finds leave the inbox page, and its counts, at once. */
export function feedWithout(
  feed: WatchedGalleryFeed,
  removed: readonly WatchedNewGallery[]
): WatchedGalleryFeed {
  const items = without(feed.items, removed, findKey);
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
  const present = new Set(feed.items.map(findKey));
  const returning = new Set(
    restored.map(findKey).filter((key) => !present.has(key))
  ).size;
  return {
    ...feed,
    items: withAdded(feed.items, restored, findKey, compareFinds).slice(
      0,
      limit
    ),
    total: feed.total + returning,
    inboxCount: feed.inboxCount + returning,
  };
}
