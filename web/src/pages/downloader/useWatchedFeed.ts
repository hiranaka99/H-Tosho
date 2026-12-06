import * as React from "react";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api, type DoujinSearchResult } from "../../lib/api";
import { toast } from "../../lib/toast";
import type { DownloaderTab } from "./state";
import {
  QUERY_STALE_TIME,
  queryKeys,
  type FollowingFeedFilters,
} from "../../lib/queryKeys";

const WATCH_PAGE_SIZE = 12;

/** One Following feed page: what the page shows, and what warms the next one. */
function feedPageQuery(filters: FollowingFeedFilters, page: number) {
  return {
    queryKey: queryKeys.followingFeed(filters, page),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api.watchedGalleryFeed(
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
    queryFn: api.watchedSearchFolders,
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
  const [reviewingKeys, setReviewingKeys] = React.useState(new Set<string>());
  // In-flight keys live in a ref too, so the review callbacks stay stable and
  // memoized cards don't all re-render whenever one review starts or ends.
  const reviewingRef = React.useRef(new Set<string>());

  const latestReview = React.useRef<
    (items: DoujinSearchResult[], reviewed: boolean) => Promise<void>
  >(async () => undefined);
  const reviewDiscoveries = React.useCallback(
    async (items: DoujinSearchResult[], reviewed: boolean) => {
      const keys = items.map((item) => `${item.source}:${item.galleryId}`);
      if (!keys.length || keys.some((key) => reviewingRef.current.has(key)))
        return;
      for (const key of keys) reviewingRef.current.add(key);
      setReviewingKeys((current) => new Set([...current, ...keys]));
      try {
        await api.reviewWatchedGalleries(
          items.map(({ source, galleryId }) => ({ source, galleryId })),
          reviewed
        );
        const handled = new Set(keys);
        onReviewed(handled);
        await qc.invalidateQueries({
          queryKey: queryKeys.watchedGalleryFeed(),
        });
        // Dismiss is one keystroke away from a mistake; every dismissal can be taken back.
        if (reviewed)
          toast({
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
              onClick: () => void latestReview.current(items, false),
            },
          });
      } catch (error) {
        toast({
          tone: "danger",
          title: "Could not update Inbox",
          description: error instanceof Error ? error.message : String(error),
        });
      } finally {
        for (const key of keys) reviewingRef.current.delete(key);
        setReviewingKeys(
          (current) =>
            new Set([...current].filter((key) => !keys.includes(key)))
        );
      }
    },
    [qc, onReviewed]
  );
  React.useEffect(() => {
    latestReview.current = reviewDiscoveries;
  }, [reviewDiscoveries]);
  const reviewGallery = React.useCallback(
    (item: DoujinSearchResult, reviewed: boolean) => {
      void reviewDiscoveries([item], reviewed);
    },
    [reviewDiscoveries]
  );
  return {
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
    foldersQuery,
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
    reviewingKeys,
    reviewDiscoveries,
    reviewGallery,
  };
}

export type WatchedFeedValue = ReturnType<typeof useWatchedFeed>;
