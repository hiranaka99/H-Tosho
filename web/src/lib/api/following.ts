import type { DoujinSource } from "../../../../server/src/contracts/doujin";
import type {
  FollowingFeedOptions,
  WatchedGalleryFeed,
  WatchedSearchPatch,
  WatchedSearch,
  WatchedSearchSummary,
} from "../../../../server/src/contracts/following";
import type {
  OkReply,
  SuggestedFollowsReply,
  WatchedCheckStartReply,
} from "../../../../server/src/contracts/replies";
import { type GetRequestOptions, requestGet, send } from "./core";

export type { SuggestedFollow } from "../../../../server/src/contracts/following";

export const suggestedFollows = (options?: GetRequestOptions) =>
  requestGet<SuggestedFollowsReply>("/watched-searches/suggestions", options);

export const followSuggestedArtist = (artist: string, source: DoujinSource) =>
  send<WatchedSearch>("POST", "/watched-searches/suggestions/follow", {
    artist,
    source,
  });

export const dismissSuggestedFollow = (artist: string, dismissed: boolean) =>
  send<OkReply>("POST", "/watched-searches/suggestions/dismiss", {
    artist,
    dismissed,
  });

export const watchedSearches = (options?: GetRequestOptions) =>
  requestGet<WatchedSearch[]>("/watched-searches", options);

/** Every watch without its latest finds: a fraction of the full listing's size. */
export const watchedSearchSummaries = (options?: GetRequestOptions) =>
  requestGet<WatchedSearchSummary[]>(
    "/watched-searches?includeResults=false",
    options
  );

export const addWatchedSearch = (source: DoujinSource, query: string) =>
  send<WatchedSearch>("POST", "/watched-searches", { source, query });

export const updateWatchedSearch = (id: number, patch: WatchedSearchPatch) =>
  send<WatchedSearch>("PATCH", `/watched-searches/${id}`, patch);

export const removeWatchedSearch = (id: number, expectedRevision: number) =>
  send<OkReply>("DELETE", `/watched-searches/${id}`, { expectedRevision });

export const checkWatchedSearches = () =>
  send<WatchedCheckStartReply>("POST", "/watched-searches/check", {});

export const watchedGalleryFeed = (
  feedOptions: FollowingFeedOptions & { includeWatches?: boolean },
  options?: GetRequestOptions
) => {
  const params = new URLSearchParams();
  if (feedOptions.view) params.set("view", feedOptions.view);
  if (feedOptions.offset !== undefined)
    params.set("offset", String(feedOptions.offset));
  if (feedOptions.limit !== undefined)
    params.set("limit", String(feedOptions.limit));
  if (feedOptions.source) params.set("source", feedOptions.source);
  if (feedOptions.searchId !== undefined)
    params.set("searchId", String(feedOptions.searchId));
  if (feedOptions.includeWatches === false)
    params.set("includeWatches", "false");
  const path = `/watched-searches/feed?${params}`;
  // Optimistic reviews share one cache shape across feeds.
  if (feedOptions.includeWatches === false)
    return requestGet<Omit<WatchedGalleryFeed, "watches">>(path, options).then(
      (page): WatchedGalleryFeed => ({ ...page, watches: [] })
    );
  return requestGet<WatchedGalleryFeed>(path, options);
};

export const reviewWatchedGalleries = (
  items: { source: DoujinSource; galleryId: string }[],
  reviewed: boolean
) => send<OkReply>("POST", "/watched-searches/review", { items, reviewed });
