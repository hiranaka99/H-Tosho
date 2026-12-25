import type { DoujinSource } from "../../../../server/src/contracts/doujin";
import type {
  FollowingFeedOptions,
  WatchedGalleryFeed,
  WatchedSearchPatch,
  WatchedSearchFolderPatch,
  WatchedNewGallery,
  WatchedSearch,
  WatchedSearchFolder,
  WatchedSearchSummary,
} from "../../../../server/src/contracts/following";
import type {
  OkReply,
  SuggestedFollowsReply,
  WatchedCheckStartReply,
} from "../../../../server/src/contracts/replies";
import { type RequestSignalOption, request, requestGet } from "./core";

export type { SuggestedFollow } from "../../../../server/src/contracts/following";

export const suggestedFollows = (options?: RequestSignalOption) =>
  requestGet<SuggestedFollowsReply>("/watched-searches/suggestions", options);

export const followSuggestedArtist = (artist: string, source: DoujinSource) =>
  request<WatchedSearch>("/watched-searches/suggestions/follow", {
    method: "POST",
    body: JSON.stringify({ artist, source }),
  });

export const dismissSuggestedFollow = (artist: string, dismissed: boolean) =>
  request<OkReply>("/watched-searches/suggestions/dismiss", {
    method: "POST",
    body: JSON.stringify({ artist, dismissed }),
  });

export const watchedSearches = (options?: RequestSignalOption) =>
  requestGet<WatchedSearch[]>("/watched-searches", options);

/** Every watch without its latest finds: a fraction of the full listing's size. */
export const watchedSearchSummaries = (options?: RequestSignalOption) =>
  requestGet<WatchedSearchSummary[]>(
    "/watched-searches?includeResults=false",
    options
  );

export const addWatchedSearch = (source: DoujinSource, query: string) =>
  request<WatchedSearch>("/watched-searches", {
    method: "POST",
    body: JSON.stringify({ source, query }),
  });

export const updateWatchedSearch = (id: number, patch: WatchedSearchPatch) =>
  request<WatchedSearch>(`/watched-searches/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });

export const removeWatchedSearch = (id: number, expectedRevision: number) =>
  request<OkReply>(`/watched-searches/${id}`, {
    method: "DELETE",
    body: JSON.stringify({ expectedRevision }),
  });

export const watchedSearchFolders = (options?: RequestSignalOption) =>
  requestGet<WatchedSearchFolder[]>("/watched-search-folders", options);

export const addWatchedSearchFolder = (name: string) =>
  request<WatchedSearchFolder>("/watched-search-folders", {
    method: "POST",
    body: JSON.stringify({ name }),
  });

export const updateWatchedSearchFolder = (
  id: number,
  patch: WatchedSearchFolderPatch
) =>
  request<WatchedSearchFolder>(`/watched-search-folders/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });

export const removeWatchedSearchFolder = (
  id: number,
  expectedRevision: number
) =>
  request<OkReply>(`/watched-search-folders/${id}`, {
    method: "DELETE",
    body: JSON.stringify({ expectedRevision }),
  });

export const checkWatchedSearches = () =>
  request<WatchedCheckStartReply>("/watched-searches/check", {
    method: "POST",
    body: JSON.stringify({}),
  });

export const watchedGalleryFeed = (
  feedOptions: FollowingFeedOptions & { includeWatches?: boolean },
  options?: RequestSignalOption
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
  if (feedOptions.folderId !== undefined)
    params.set("folderId", String(feedOptions.folderId));
  if (feedOptions.includeWatches === false)
    params.set("includeWatches", "false");
  const path = `/watched-searches/feed?${params}`;
  // Optimistic reviews and folder moves share one cache shape across feeds.
  if (feedOptions.includeWatches === false)
    return requestGet<Omit<WatchedGalleryFeed, "watches">>(path, options).then(
      (page): WatchedGalleryFeed => ({ ...page, watches: [] })
    );
  return requestGet<WatchedGalleryFeed>(path, options);
};

export const reviewWatchedGalleries = (
  items: { source: DoujinSource; galleryId: string }[],
  reviewed: boolean
) =>
  request<OkReply>("/watched-searches/review", {
    method: "POST",
    body: JSON.stringify({ items, reviewed }),
  });

export const watchedSearchNew = (
  limit?: number,
  options?: RequestSignalOption
) =>
  requestGet<WatchedNewGallery[]>(
    `/watched-searches/new${limit ? `?limit=${limit}` : ""}`,
    options
  );
