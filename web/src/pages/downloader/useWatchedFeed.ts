import * as React from "react";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { DoujinSearchResult } from "../../lib/api/doujin";
import {
  reviewWatchedGalleries,
  watchedGalleryFeed,
  watchedSearchFolders,
} from "../../lib/api/following";
import { toast } from "../../lib/toast";
import type { DownloaderTab } from "./state";
import { useStableCallback } from "../../lib/useStableCallback";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../../../server/src/contracts/following";
import {
  FEED_PAGE_SIZE,
  findKey,
  followersOf,
  reviewedFeeds,
  type Followers,
  type ReviewChange,
} from "./followingFeedCache";
import {
  QUERY_STALE_TIME,
  queryKeys,
  type FollowingFeedFilters,
} from "../../lib/queryKeys";

const WATCH_PAGE_SIZE = FEED_PAGE_SIZE;

/** The finds behind these cards, as the cached feeds last listed them. */
function findsOf(
  items: readonly DoujinSearchResult[],
  feeds: readonly (readonly [unknown, WatchedGalleryFeed | undefined])[]
): WatchedNewGallery[] {
  const known = new Map<string, WatchedNewGallery>();
  for (const [, feed] of feeds)
    for (const find of feed?.items ?? []) known.set(findKey(find), find);
  return items.map(
    (item) =>
      known.get(findKey(item)) ?? {
        source: item.source,
        galleryId: item.galleryId,
        title: item.title,
        url: item.url,
        coverUrl: item.coverUrl ?? undefined,
        pageCount: item.pageCount ?? undefined,
        artists: item.artists,
        language: item.language ?? undefined,
        query: "",
        watchLabel: "",
        watchRemoved: false,
        foundAt: "",
        searchId: -1,
        reviewedAt: null,
      }
  );
}

/** One Following feed page: what the page shows, and what warms the next one. */
function feedPageQuery(filters: FollowingFeedFilters, page: number) {
  return {
    queryKey: queryKeys.followingFeed(filters, page),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      watchedGalleryFeed(
        {
          ...filters,
          offset: (page - 1) * WATCH_PAGE_SIZE,
          limit: WATCH_PAGE_SIZE,
        },
        { signal }
      ),
    // A prefetched page is still fresh when the user steps onto it.
    staleTime: QUERY_STALE_TIME.SHORT,
  };
}

export function useWatchedFeed(
  tab: DownloaderTab,
  onReviewed: (keys: Set<string>) => void
) {
  const [feedView, setFeedView] = React.useState<"inbox" | "history">("inbox");
  const [feedSource, setFeedSource] = React.useState("");
  const [feedWatch, setFeedWatch] = React.useState("");
  const [feedFolder, setFeedFolder] = React.useState("");
  const foldersQuery = useQuery({
    queryKey: queryKeys.watchedSearchFolders(),
    queryFn: watchedSearchFolders,
    enabled: tab === "watched",
    staleTime: 30_000,
  });
  const [feedPage, setFeedPage] = React.useState(1);
  // A deleted folder drops out of the filters.
  if (
    foldersQuery.isSuccess &&
    feedFolder &&
    feedFolder !== "unfiled" &&
    !foldersQuery.data.some((folder) => String(folder.id) === feedFolder)
  ) {
    setFeedFolder("");
    setFeedWatch("");
    setFeedPage(1);
  }
  const feedFilters = React.useMemo<FollowingFeedFilters>(
    () => ({
      view: feedView,
      source: feedSource || undefined,
      searchId: feedWatch ? Number(feedWatch) : undefined,
      folderId:
        feedFolder === "unfiled"
          ? "unfiled"
          : feedFolder
            ? Number(feedFolder)
            : undefined,
    }),
    [feedView, feedSource, feedWatch, feedFolder]
  );
  const {
    data: galleryFeed,
    isFetching: feedLoading,
    isSuccess: feedSucceeded,
    isPlaceholderData: feedIsPrevious,
    isError: feedFailed,
    error: feedError,
    refetch: retryFeed,
  } = useQuery({
    ...feedPageQuery(feedFilters, feedPage),
    enabled: tab === "watched",
    // The current finds stay on screen until another view or page arrives.
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  // The Watch filter only offers watches the other filters can still match.
  const feedWatches = React.useMemo(() => {
    if (!galleryFeed) return undefined;
    const bySource = feedSource
      ? galleryFeed.watches.filter((watch) => watch.source === feedSource)
      : galleryFeed.watches;
    if (!feedFolder) return bySource;
    if (feedFolder === "unfiled")
      return bySource.filter(
        (watch) => watch.folderId === null || watch.removed
      );
    const folderId = Number(feedFolder);
    return bySource.filter(
      (watch) => watch.folderId === folderId && !watch.removed
    );
  }, [galleryFeed, feedFolder, feedSource]);
  const filtersActive = Boolean(feedWatch || feedSource || feedFolder);
  const clearFilters = React.useCallback(() => {
    setFeedWatch("");
    setFeedSource("");
    setFeedFolder("");
    setFeedPage(1);
  }, []);
  // So does a watch the other filters no longer match.
  if (
    feedSucceeded &&
    !feedLoading &&
    feedWatch &&
    feedWatches &&
    !feedWatches.some((watch) => watch.id === Number(feedWatch))
  ) {
    setFeedWatch("");
    setFeedPage(1);
  }
  const feedItems = React.useMemo<DoujinSearchResult[]>(
    () =>
      (galleryFeed?.items ?? []).map((g) => ({
        source: g.source,
        galleryId: g.galleryId,
        // Downloads resolve against the find's own site (E-Hentai or ExHentai).
        url: g.url,
        title: g.title,
        coverUrl: g.coverUrl ?? undefined,
        pageCount: g.pageCount,
        tags: [],
        artists: g.artists ?? [],
        language: g.language,
      })),
    [galleryFeed]
  );
  // Every find this feed has shown, so a selection keeps them reviewable after
  // they leave the current page (the current page counts on its own). The set
  // only grows, in place, so recording a new page's finds costs no render.
  const [knownDiscoveries] = React.useState(() => new Set<string>());
  React.useEffect(() => {
    for (const item of feedItems)
      knownDiscoveries.add(`${item.source}:${item.galleryId}`);
  }, [feedItems, knownDiscoveries]);
  const feedMetaByKey = React.useMemo(
    () =>
      new Map(
        (galleryFeed?.items ?? []).map((g) => [`${g.source}:${g.galleryId}`, g])
      ),
    [galleryFeed]
  );
  const feedPageCount = Math.max(
    1,
    Math.ceil((galleryFeed?.total ?? 0) / WATCH_PAGE_SIZE)
  );
  const feedCurPage = Math.min(feedPage, feedPageCount);
  // A previous view's page count says nothing about this one.
  if (galleryFeed && !feedIsPrevious && feedPage > feedPageCount)
    setFeedPage(feedPageCount);
  // Stepping forward is instant: the next page is fetched while this one is
  // read, and again whenever this one refreshes (a review may shift it).
  const qc = useQueryClient();
  const hasNextPage =
    tab === "watched" && !feedIsPrevious && feedCurPage < feedPageCount;
  React.useEffect(() => {
    if (hasNextPage)
      void qc.prefetchQuery(feedPageQuery(feedFilters, feedCurPage + 1));
  }, [qc, hasNextPage, feedFilters, feedCurPage, galleryFeed]);
  const feedPageItems = feedItems;

  // ---------------- optimistic review ----------------
  // Dismiss and Restore change every cached feed at once (pages, Home, the
  // Inbox count), then the request follows. Requests go out one after another
  // so Undo reaches the server after the dismissal it takes back.
  const followers = React.useRef<Followers>(new Map());
  /** The latest review of each find, so a failure undoes only its own change. */
  const latestReview = React.useRef(new Map<string, number>());
  const reviewCount = React.useRef(0);
  const reviewQueue = React.useRef<Promise<unknown>>(Promise.resolve());
  const reviewsInFlight = React.useRef(0);
  const undoReview = React.useRef<
    (items: DoujinSearchResult[]) => Promise<boolean>
  >(async () => true);

  const reviewDiscoveries = useStableCallback(
    async (items: DoujinSearchResult[], reviewed: boolean) => {
      if (!items.length) return true;
      const id = ++reviewCount.current;
      const feedKey = queryKeys.watchedGalleryFeed();
      // A refetch on its way would land the old finds over this change.
      await qc.cancelQueries({ queryKey: feedKey });
      const cached = () =>
        qc.getQueriesData<WatchedGalleryFeed>({ queryKey: feedKey });
      const finds = findsOf(items, cached());
      const apply = (change: Omit<ReviewChange, "followers">) => {
        for (const [key, feed] of reviewedFeeds(cached(), {
          ...change,
          followers: followers.current,
        }))
          qc.setQueryData(key, feed);
      };
      if (reviewed)
        followers.current = followersOf(cached(), finds, followers.current);
      const reviewedAt = new Date().toISOString();
      apply({ finds, reviewed, reviewedAt });
      for (const find of finds) latestReview.current.set(findKey(find), id);
      if (reviewed) onReviewed(new Set(finds.map(findKey)));
      // Dismiss is one keystroke away from a mistake; every dismissal can be taken back.
      const withdrawUndo = reviewed
        ? toast({
            tone: "info",
            title:
              items.length === 1
                ? "Dismissed"
                : `Dismissed ${items.length} finds`,
            description:
              items.length === 1
                ? `“${items[0].title}” moved out of Inbox. It stays in All finds.`
                : "They moved out of Inbox and stay in All finds.",
            action: {
              label: "Undo",
              onClick: () => void undoReview.current(items),
            },
          })
        : undefined;

      reviewsInFlight.current++;
      const request = reviewQueue.current.then(() =>
        reviewWatchedGalleries(
          items.map(({ source, galleryId }) => ({ source, galleryId })),
          reviewed
        )
      );
      reviewQueue.current = request.catch(() => undefined);
      const own = () =>
        finds.filter((find) => latestReview.current.get(findKey(find)) === id);
      try {
        await request;
        return true;
      } catch (error) {
        // A dismissal that didn't happen has nothing to undo.
        withdrawUndo?.();
        // Finds reviewed again since then keep their newer state.
        const rollback = own();
        if (rollback.length)
          apply({ finds: rollback, reviewed: !reviewed, reviewedAt });
        toast({
          tone: "danger",
          title: "Could not update Inbox",
          description: error instanceof Error ? error.message : String(error),
        });
        return false;
      } finally {
        for (const find of own()) latestReview.current.delete(findKey(find));
        // Once the last review is answered, the server's feeds replace the guesses.
        if (--reviewsInFlight.current === 0)
          void qc.invalidateQueries({ queryKey: feedKey });
      }
    }
  );
  React.useEffect(() => {
    undoReview.current = (items) => reviewDiscoveries(items, false);
  }, [reviewDiscoveries]);
  const reviewGallery = React.useCallback(
    (item: DoujinSearchResult, reviewed: boolean) =>
      reviewDiscoveries([item], reviewed),
    [reviewDiscoveries]
  );
  return React.useMemo(
    () => ({
      filtersActive,
      clearFilters,
      feedView,
      setFeedView,
      feedSource,
      setFeedSource,
      feedWatch,
      setFeedWatch,
      feedFolder,
      setFeedFolder,
      foldersQuery: {
        data: foldersQuery.data,
        error: foldersQuery.error,
        refetch: foldersQuery.refetch,
        isSuccess: foldersQuery.isSuccess,
      },
      feedPage,
      setFeedPage,
      galleryFeed,
      feedWatches,
      feedLoading,
      feedFailed,
      feedError,
      retryFeed,
      feedItems,
      knownDiscoveries,
      feedMetaByKey,
      feedPageCount,
      feedCurPage,
      feedPageItems,
      reviewDiscoveries,
      reviewGallery,
    }),
    [
      filtersActive,
      clearFilters,
      feedView,
      setFeedView,
      feedSource,
      setFeedSource,
      feedWatch,
      setFeedWatch,
      feedFolder,
      setFeedFolder,
      foldersQuery.data,
      foldersQuery.error,
      foldersQuery.refetch,
      foldersQuery.isSuccess,
      feedPage,
      setFeedPage,
      galleryFeed,
      feedWatches,
      feedLoading,
      feedFailed,
      feedError,
      retryFeed,
      feedItems,
      knownDiscoveries,
      feedMetaByKey,
      feedPageCount,
      feedCurPage,
      feedPageItems,
      reviewDiscoveries,
      reviewGallery,
    ]
  );
}

export type WatchedFeedValue = ReturnType<typeof useWatchedFeed>;
