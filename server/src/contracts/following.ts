import { isDoujinSource, type DoujinSource } from "./doujin.js";
import {
  arrayOf,
  isBoolean,
  isNumber,
  isOneOf,
  isString,
  isStringArray,
  literal,
  nullable,
  objectOf,
  optional,
  type Guard,
} from "./guards.js";
export const NOTIFICATION_MODES = ["in-app", "immediate"] as const;
export type NotificationMode = (typeof NOTIFICATION_MODES)[number];

/** One cadence list for the global default and per-watch overrides. */
export const FOLLOWING_INTERVAL_MINUTES = [
  5, 15, 30, 60, 180, 360, 720, 1440,
] as const;
export type FollowingInterval = (typeof FOLLOWING_INTERVAL_MINUTES)[number];

/** A persisted per-watch cadence; a value that is not an offered cadence falls back to the global default (null). */
export function storedFollowingInterval(
  minutes: number | null
): FollowingInterval | null {
  return isOneOf(FOLLOWING_INTERVAL_MINUTES, minutes) ? minutes : null;
}

/** A persisted notification mode; anything unrecognised gets the column default. */
export function storedNotificationMode(mode: string): NotificationMode {
  return isOneOf(NOTIFICATION_MODES, mode) ? mode : "immediate";
}
export const FOLLOWING_SEARCH_LIMIT = 50;
export const FOLLOWING_TARGET_LIMIT = 100;

export interface CheckWatchedSearchesCommand {
  mode?: "manual" | "due";
  watchIds?: number[];
}

export interface WatchedSearchResultItem {
  galleryId: string;
  title: string;
  url?: string;
  coverUrl?: string;
  pageCount?: number;
}

/**
 * A watch as the slim listing (`includeResults=false`) returns it: every
 * field except its latest finds.
 */
export interface WatchedSearchSummary {
  id: number;
  source: DoujinSource;
  query: string;
  displayName: string | null;
  folderId: number | null;
  pausedAt: string | null;
  intervalMinutes: FollowingInterval | null;
  notificationMode: NotificationMode;
  effectiveIntervalMinutes: number;
  nextCheckAt: string | null;
  revision: number;
  coverageLimit: number;
  lastCheckedAt: string | null;
  lastResultCount: number | null;
  seenCount: number;
  lastNewCount: number | null;
  lastFindsAt: string | null;
  lastAttemptedAt: string | null;
  lastFailedAt: string | null;
  lastError: string | null;
  /**
   * An E-Hentai watch waiting because no E-Hentai account is saved: checks
   * skip it, without counting a failure, until one is. Derived from the
   * account whenever the watch is read; never stored.
   */
  needsAccount: boolean;
}

export interface WatchedSearch extends WatchedSearchSummary {
  lastResults: WatchedSearchResultItem[];
}

export interface WatchedSearchPatch {
  expectedRevision: number;
  displayName?: string | null;
  folderId?: number | null;
  paused?: boolean;
  intervalMinutes?: FollowingInterval | null;
  notificationMode?: NotificationMode;
}

export interface WatchedSearchFolder {
  id: number;
  name: string;
  position: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface WatchedSearchFolderPatch {
  expectedRevision: number;
  name?: string;
  position?: number;
}

export interface WatchedNewGallery {
  source: DoujinSource;
  galleryId: string;
  title: string;
  url?: string;
  coverUrl?: string;
  pageCount?: number;
  query: string;
  watchLabel: string;
  watchRemoved: boolean;
  foundAt: string;
  searchId: number;
  artists: string[];
  language?: string;
  reviewedAt: string | null;
  /** Owned copy this find is an uncensored/decensored edition of, checked when it was found. */
  betterEditionOf?: { title: string };
}

export interface WatchedGalleryFeed {
  items: WatchedNewGallery[];
  total: number;
  inboxCount: number;
  historyCount: number;
  /** Unreviewed finds that are better editions of owned galleries (same filters). */
  betterEditionCount: number;
  watches: {
    id: number;
    query: string;
    source: DoujinSource;
    watchLabel: string;
    folderId: number | null;
    removed: boolean;
  }[];
}

export interface FollowingFeedOptions {
  view?: "inbox" | "history";
  source?: string;
  searchId?: number;
  folderId?: number | "unfiled";
  offset?: number;
  limit?: number;
}

export function effectiveFollowingInterval(
  globalMinutes: number,
  pausedAt: string | null,
  intervalMinutes: FollowingInterval | null
): number {
  return globalMinutes === 0 || pausedAt !== null
    ? 0
    : (intervalMinutes ?? globalMinutes);
}

/** An artist the user collects but does not follow yet, with the evidence behind the suggestion. */
export interface SuggestedFollow {
  artist: string;
  /** Source the watch would run on: where most of this artist's galleries came from. */
  source: DoujinSource;
  /** The watch query compiled for that source. */
  query: string;
  /** Downloaded galleries credited to this artist. */
  downloads: number;
  /** Recommendation picks marked More like this. */
  liked: number;
  /** A few downloaded titles, for recognition. */
  titles: string[];
  lastDownloadedAt: string | null;
}

const isWatchedSearchResultItem: Guard<WatchedSearchResultItem> = objectOf({
  galleryId: isString,
  title: isString,
  url: optional(isString),
  coverUrl: optional(isString),
  pageCount: optional(isNumber),
});

const WATCHED_SEARCH_SUMMARY = {
  id: isNumber,
  source: isDoujinSource,
  query: isString,
  displayName: nullable(isString),
  folderId: nullable(isNumber),
  pausedAt: nullable(isString),
  intervalMinutes: nullable(literal(...FOLLOWING_INTERVAL_MINUTES)),
  notificationMode: literal(...NOTIFICATION_MODES),
  effectiveIntervalMinutes: isNumber,
  nextCheckAt: nullable(isString),
  revision: isNumber,
  coverageLimit: isNumber,
  lastCheckedAt: nullable(isString),
  lastResultCount: nullable(isNumber),
  seenCount: isNumber,
  lastNewCount: nullable(isNumber),
  lastFindsAt: nullable(isString),
  lastAttemptedAt: nullable(isString),
  lastFailedAt: nullable(isString),
  lastError: nullable(isString),
  needsAccount: isBoolean,
};

export const isWatchedSearchSummary: Guard<WatchedSearchSummary> = objectOf(
  WATCHED_SEARCH_SUMMARY
);

export const isWatchedSearch: Guard<WatchedSearch> = objectOf({
  ...WATCHED_SEARCH_SUMMARY,
  lastResults: arrayOf(isWatchedSearchResultItem),
});

export const isWatchedSearchFolder: Guard<WatchedSearchFolder> = objectOf({
  id: isNumber,
  name: isString,
  position: isNumber,
  revision: isNumber,
  createdAt: isString,
  updatedAt: isString,
});

export const isWatchedNewGallery: Guard<WatchedNewGallery> = objectOf({
  source: isDoujinSource,
  galleryId: isString,
  title: isString,
  url: optional(isString),
  coverUrl: optional(isString),
  pageCount: optional(isNumber),
  query: isString,
  watchLabel: isString,
  watchRemoved: isBoolean,
  foundAt: isString,
  searchId: isNumber,
  artists: isStringArray,
  language: optional(isString),
  reviewedAt: nullable(isString),
  betterEditionOf: optional(objectOf({ title: isString })),
});

const galleryPage = {
  items: arrayOf(isWatchedNewGallery),
  total: isNumber,
  inboxCount: isNumber,
  historyCount: isNumber,
  betterEditionCount: isNumber,
};

export const isWatchedGalleryPage: Guard<Omit<WatchedGalleryFeed, "watches">> =
  objectOf(galleryPage);

export const isWatchedGalleryFeed: Guard<WatchedGalleryFeed> = objectOf({
  ...galleryPage,
  watches: arrayOf(
    objectOf({
      id: isNumber,
      query: isString,
      source: isDoujinSource,
      watchLabel: isString,
      folderId: nullable(isNumber),
      removed: isBoolean,
    })
  ),
});

export const isSuggestedFollow: Guard<SuggestedFollow> = objectOf({
  artist: isString,
  source: isDoujinSource,
  query: isString,
  downloads: isNumber,
  liked: isNumber,
  titles: isStringArray,
  lastDownloadedAt: nullable(isString),
});
