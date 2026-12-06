import type { QueryKey } from "@tanstack/react-query";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../../../server/src/contracts/following";
import {
  followingFeedPage,
  type FollowingFeedFilters,
} from "../../lib/queryKeys";

/**
 * How every cached Following feed changes the moment finds are dismissed or
 * restored, before the server confirms: the Following tab's pages (current,
 * prefetched or visited, under any filters), Home's inbox and the Inbox count.
 *
 * An Inbox page that loses a find fills up from the cached page after it, and
 * a restored find goes back where it was, so stepping pages afterwards shows
 * neither a gap nor a dismissed find. Finds that fall on pages nobody has
 * fetched only change the counts; the refetch once the server answers settles
 * the rest.
 */

export const FEED_PAGE_SIZE = 12;

export const findKey = (find: { source: string; galleryId: string }) =>
  `${find.source}:${find.galleryId}`;

export interface ReviewChange {
  /** The finds, as a feed last listed them. */
  finds: readonly WatchedNewGallery[];
  /** Dismissed (`true`) or back in Inbox (`false`). */
  reviewed: boolean;
  /** When the dismissal happened, as All finds shows it. */
  reviewedAt: string;
  /** Where finds that left Inbox stood, from `followersOf`. */
  followers: Followers;
}

/**
 * Per list of feed pages, the find that followed each find when it left Inbox
 * (null when it was last), so a restored find goes back in place.
 */
export type Followers = ReadonlyMap<string, ReadonlyMap<string, string | null>>;

type FeedEntry = readonly [QueryKey, WatchedGalleryFeed | undefined];

interface Page {
  key: QueryKey;
  feed: WatchedGalleryFeed;
  /** Page number among its group's pages. */
  number: number;
}

/** Feeds that list the same finds, a page at a time. */
interface Group {
  id: string;
  filters: FollowingFeedFilters;
  /** How many finds a page holds. */
  size: number;
  pages: Page[];
}

function groupsOf(entries: readonly FeedEntry[]): Group[] {
  const groups = new Map<string, Group>();
  for (const [key, feed] of entries) {
    if (!feed) continue;
    const page = followingFeedPage(key);
    if (page) {
      const { filters, page: number } = page;
      const id = JSON.stringify(filters);
      const group = groups.get(id) ?? {
        id,
        filters,
        size: FEED_PAGE_SIZE,
        pages: [],
      };
      group.pages.push({ key, feed, number });
      groups.set(id, group);
    } else {
      // Home's inbox and the Inbox count: the first unfiltered Inbox finds.
      // A page shorter than its total is as long as it gets.
      const id = JSON.stringify(key);
      groups.set(id, {
        id,
        filters: { view: "inbox" },
        size: feed.items.length < feed.total ? feed.items.length : Infinity,
        pages: [{ key, feed, number: 1 }],
      });
    }
  }
  return [...groups.values()];
}

/** Whether the filters would list this find, as far as its own watch tells. */
function listedUnder(
  find: WatchedNewGallery,
  filters: FollowingFeedFilters,
  watches: WatchedGalleryFeed["watches"]
): boolean {
  if (filters.source && find.source !== filters.source) return false;
  if (filters.searchId !== undefined && find.searchId !== filters.searchId)
    return false;
  if (filters.folderId !== undefined) {
    const watch = watches.find((entry) => entry.id === find.searchId);
    const folder =
      !watch || watch.removed || find.watchRemoved ? null : watch.folderId;
    if (
      filters.folderId === "unfiled"
        ? folder !== null
        : folder !== filters.folderId
    )
      return false;
  }
  return true;
}

/** Runs of consecutive cached pages, each read as one list. */
function runsOf(pages: Page[]): Page[][] {
  const sorted = pages.toSorted((a, b) => a.number - b.number);
  const runs: Page[][] = [];
  for (const page of sorted) {
    const run = runs.at(-1);
    if (run && run[run.length - 1].number + 1 === page.number) run.push(page);
    else runs.push([page]);
  }
  return runs;
}

/** Where a restored find goes in a list: before its old follower, else by age. */
function placeOf(
  find: WatchedNewGallery,
  list: readonly WatchedNewGallery[],
  followers: ReadonlyMap<string, string | null> | undefined
): { index: number; placed: boolean } {
  const keys = list.map(findKey);
  const seen = new Set<string>();
  let follower = followers?.get(findKey(find));
  while (follower && !seen.has(follower)) {
    const index = keys.indexOf(follower);
    if (index >= 0) return { index, placed: true };
    seen.add(follower);
    follower = followers?.get(follower);
  }
  // The feed lists newest finds first.
  const older = list.findIndex((entry) => entry.foundAt < find.foundAt);
  return { index: older < 0 ? list.length : older, placed: false };
}

/** The list without these finds. */
export function withoutFinds<T extends WatchedNewGallery>(
  list: readonly T[],
  finds: readonly WatchedNewGallery[]
): T[] {
  const keys = new Set(finds.map(findKey));
  return list.filter((item) => !keys.has(findKey(item)));
}

/**
 * The list with restored finds back in Inbox, each before its old follower
 * when one is still listed, else by age. `fits` may refuse a place (one that
 * belongs on a page nobody fetched). Finds already listed stay as they are.
 */
export function withRestoredFinds(
  list: readonly WatchedNewGallery[],
  finds: readonly WatchedNewGallery[],
  followers?: ReadonlyMap<string, string | null>,
  fits: (
    place: { index: number; placed: boolean },
    list: readonly WatchedNewGallery[]
  ) => boolean = () => true
): WatchedNewGallery[] {
  let out = [...list];
  for (const find of finds) {
    if (out.some((item) => findKey(item) === findKey(find))) continue;
    const place = placeOf(find, out, followers);
    if (fits(place, out))
      out = out.toSpliced(place.index, 0, { ...find, reviewedAt: null });
  }
  return out;
}

function counted(
  feed: WatchedGalleryFeed,
  inbox: boolean,
  delta: number,
  betterDelta: number
): WatchedGalleryFeed {
  return {
    ...feed,
    total: inbox ? Math.max(0, feed.total + delta) : feed.total,
    inboxCount: Math.max(0, feed.inboxCount + delta),
    betterEditionCount: Math.max(0, feed.betterEditionCount + betterDelta),
  };
}

function changedGroup(
  group: Group,
  change: ReviewChange,
  out: [QueryKey, WatchedGalleryFeed][]
) {
  const { filters, size, pages } = group;
  const inbox = filters.view === "inbox";
  const listed = new Set(pages.flatMap((page) => page.feed.items.map(findKey)));
  const watches = pages[0].feed.watches;
  // A dismissed find leaves Inbox, and a restored one joins it, wherever these
  // filters list it.
  const changing = change.finds.filter((find) =>
    inbox && !change.reviewed
      ? !listed.has(findKey(find)) && listedUnder(find, filters, watches)
      : listed.has(findKey(find)) || listedUnder(find, filters, watches)
  );
  if (!changing.length) return;
  const sign = change.reviewed ? -1 : 1;
  const delta = sign * changing.length;
  const betterDelta =
    sign * changing.filter((find) => find.betterEditionOf).length;

  if (!inbox) {
    // All finds keeps every find; only its review state changes.
    const keys = new Set(change.finds.map(findKey));
    for (const page of pages)
      out.push([
        page.key,
        counted(
          {
            ...page.feed,
            items: page.feed.items.map((item) =>
              keys.has(findKey(item))
                ? {
                    ...item,
                    reviewedAt: change.reviewed ? change.reviewedAt : null,
                  }
                : item
            ),
          },
          false,
          delta,
          betterDelta
        ),
      ]);
    return;
  }

  for (const run of runsOf(pages)) {
    const first = run[0];
    const offset = (first.number - 1) * size;
    const cached = run.flatMap((page) => page.feed.items);
    const reachesEnd = offset + cached.length >= first.feed.total;
    const list = change.reviewed
      ? withoutFinds(cached, change.finds)
      : withRestoredFinds(
          cached,
          changing,
          change.followers.get(group.id),
          // A find that sorts before or after the cached pages belongs on a
          // page nobody has fetched.
          ({ index, placed }, current) =>
            !(!placed && index === 0 && offset > 0) &&
            !(index === current.length && !reachesEnd)
        );
    run.forEach((page, i) =>
      out.push([
        page.key,
        counted(
          {
            ...page.feed,
            items: list.slice(i * size, (i + 1) * size),
          },
          true,
          delta,
          betterDelta
        ),
      ])
    );
  }
}

/** Every cached feed that changes, with its new data. */
export function reviewedFeeds(
  entries: readonly FeedEntry[],
  change: ReviewChange
): [QueryKey, WatchedGalleryFeed][] {
  const out: [QueryKey, WatchedGalleryFeed][] = [];
  for (const group of groupsOf(entries)) changedGroup(group, change, out);
  return out;
}

/**
 * Adds, for each find leaving Inbox, the find after it on each cached list of
 * pages that shows it, so Undo can put it back in place.
 */
export function followersOf(
  entries: readonly FeedEntry[],
  finds: readonly WatchedNewGallery[],
  earlier: Followers = new Map()
): Followers {
  const leaving = new Set(finds.map(findKey));
  const all = new Map(earlier);
  for (const group of groupsOf(entries)) {
    if (group.filters.view !== "inbox") continue;
    const followers = new Map(all.get(group.id));
    for (const run of runsOf(group.pages)) {
      const keys = run.flatMap((page) => page.feed.items.map(findKey));
      keys.forEach((key, i) => {
        if (leaving.has(key))
          followers.set(
            key,
            keys.slice(i + 1).find((next) => !leaving.has(next)) ?? null
          );
      });
    }
    all.set(group.id, followers);
  }
  return all;
}
