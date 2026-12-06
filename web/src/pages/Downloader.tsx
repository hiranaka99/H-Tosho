import {
  useGallerySelection,
  resolveGallerySelection,
} from "./downloader/useGallerySelection";
import { useWatchedFeed } from "./downloader/useWatchedFeed";
import { useRecommendations } from "./downloader/useRecommendations";
import { gallerySearchReducer } from "./downloader/searchState";
import { useGalleryDownload } from "./downloader/useGalleryDownload";
import * as React from "react";
import {
  keepPreviousData,
  queryOptions,
  skipToken,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  NavigationType,
  useLocation,
  useNavigationType,
  useSearchParams,
} from "react-router";
import { Compass } from "lucide-react";
import {
  api,
  type DoujinSource,
  type DoujinSort,
  type DoujinSearchResult,
  type UnifiedSearchEntry,
} from "../lib/api";
import type { WatchedSearchSummary } from "../../../server/src/contracts/following";
import {
  sameWatchQuery,
  watchRequestLimitWarning,
} from "../../../server/src/contracts/watchRules";
import {
  useEhentaiAccount,
  useWatchAccountReason,
} from "../lib/useEhentaiAccount";
import { buildTagSearchFragment, cn } from "../lib/utils";
import { downloadErrorHelp } from "../lib/downloadErrors";
import { toast } from "../lib/toast";
import { useDownloadSummary } from "../lib/DownloadsContext";
import {
  PageHeader,
  SegmentedTabs,
  SegmentedControl,
  TabPanel,
} from "../components/ui";
import { QUERY_STALE_TIME, queryKeys } from "../lib/queryKeys";
const MergeIntoSeriesDialog = React.lazy(() =>
  import("../components/MergeIntoSeriesDialog").then((m) => ({
    default: m.MergeIntoSeriesDialog,
  }))
);
const GalleryFeedbackDialog = React.lazy(() =>
  import("../components/RecommendationFeedback").then((m) => ({
    default: m.GalleryFeedbackDialog,
  }))
);
import {
  GallerySelectionBar,
  type GallerySelectionActions,
} from "../components/GallerySelectionBar";
import {
  switchProviderSearch,
  type TranslationLink,
} from "../lib/searchTranslation";

import {
  type DownloaderStateCache,
  type DownloaderTab,
  isDownloaderTab,
  readDownloaderState,
  readFollowingScrollTop,
  type SearchScope,
  SOURCE_COLORS,
  SOURCE_LABELS,
  SOURCE_OPTIONS,
  writeDownloaderState,
} from "./downloader/state";
import { DownloadDestination } from "./downloader/DownloadSetup";
import {
  loadDownloadManager,
  loadGalleryDetailModal,
  preloadDownloadManager,
  scheduleIdleDiscoverPreload,
} from "./downloader/chunks";
import { DownloadsSkeleton } from "./downloader/DownloadsSkeleton";
const GalleryDetailModal = React.lazy(() =>
  loadGalleryDetailModal().then((m) => ({
    default: m.GalleryDetailModal,
  }))
);
const ManagerTab = React.lazy(() =>
  loadDownloadManager().then((m) => ({
    default: m.ManagerTab,
  }))
);
import { UnifiedSearchTab } from "./downloader/UnifiedSearchTab";
import { BetterEditionsTab } from "./downloader/BetterEditionsTab";
import {
  NativeSearchSection,
  RESULTS_PAGE_SIZE,
  type TranslationNotice,
} from "./downloader/NativeSearchSection";
import { RecommendationsTab } from "./downloader/RecommendationsTab";
import { FollowingTab } from "./downloader/FollowingTab";
import type { GalleryGridProps } from "./downloader/galleryGrid";
import { WatchSearchButton } from "./downloader/SearchResultsHeader";
import { useUnifiedSearch, toWebResult } from "./downloader/useUnifiedSearch";
import { useLibraryMatchReports } from "./downloader/useLibraryMatches";
import {
  galleryKey,
  galleryOwnership,
  libraryMatchFor,
} from "./downloader/ownership";
import { folderNameFrom } from "../lib/mergeNames";
import type { MergeDownloadResult } from "./downloader/MergeDownloadDialog";
const MergeDownloadDialog = React.lazy(() =>
  import("./downloader/MergeDownloadDialog").then((m) => ({
    default: m.MergeDownloadDialog,
  }))
);
import { useDownloaderTransitions } from "./downloader/motion";
import {
  canWatchDoujinSource,
  offeredSort,
} from "../../../server/src/contracts/doujinProviders/index";
import { isDoujinSource } from "../../../server/src/contracts/doujin";
const EMPTY_GALLERIES: DoujinSearchResult[] = [];

/** Inline style exposing the selection tray's height to the page's CSS. */
function selectionTrayStyle(
  height: number
): React.CSSProperties & { "--selection-tray-height": string } {
  return { "--selection-tray-height": `${height}px` };
}

/** A handler whose identity never changes but always runs the latest closure. */
function useStableHandler<A extends unknown[], R>(
  handler: (...args: A) => R
): (...args: A) => R {
  const ref = React.useRef(handler);
  React.useLayoutEffect(() => {
    ref.current = handler;
  });
  return React.useCallback((...args: A) => ref.current(...args), []);
}

/** One edition group's selectable variant (the stable primary unless `key` names another). */
function webVariant(
  entry: UnifiedSearchEntry,
  key: string | null
): DoujinSearchResult {
  const variant =
    (key
      ? entry.variants.find((v) => `${v.source}:${v.galleryId}` === key)
      : undefined) ?? entry.variants[0];
  if (!variant) return toWebResult(entry.primary);
  return {
    source: variant.source,
    galleryId: variant.galleryId,
    title: variant.title,
    coverUrl: variant.coverUrl,
    tags: [],
    artists: variant.artists,
    language: variant.language,
    pageCount: variant.pageCount,
    uploadedAt: variant.uploadedAt,
    url: variant.url ?? undefined,
  };
}
/** Every gallery key an edition group can be selected by. */
const entryKeys = (entry: UnifiedSearchEntry) => [
  `${entry.primary.source}:${entry.primary.galleryId}`,
  ...entry.variants.map((v) => `${v.source}:${v.galleryId}`),
];
// The server saves a watch's query normalized (an E-Hentai query always names
// its language), and older watches may predate that, so both sides are
// compared normalized.
const sameWatch = (
  watch: WatchedSearchSummary,
  target: { source: DoujinSource; query: string }
) =>
  watch.source === target.source &&
  sameWatchQuery(target.source, watch.query, target.query);

// One request per source (at most a handful), so they run side by side;
// every request settles before the lists refetch, and the first failure is reported.
const settleAll = async (requests: Promise<unknown>[]) => {
  const failed = (await Promise.allSettled(requests)).find(
    (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected"
  );
  if (failed) throw failed.reason;
};

export function Downloader() {
  const qc = useQueryClient();
  // Warm Gallery Detail and the Download Manager once the page has settled.
  React.useEffect(() => scheduleIdleDiscoverPreload(), []);
  // Search cards consume live tasks so each doujin reflects queued, downloading,
  // or paused state. Deep links from the Libraries page override cached search
  // state; ordinary navigation restores the last input, committed search, and
  // result page.
  const [searchParams, setSearchParams] = useSearchParams();
  const { key: locationKey, search: locationSearch } = useLocation();
  const navigationType = useNavigationType();
  const followingEntry = `${locationKey}:${locationSearch}`;
  const followingScrollTop = React.useMemo(
    () =>
      navigationType === NavigationType.Pop
        ? readFollowingScrollTop(followingEntry)
        : undefined,
    [navigationType, followingEntry]
  );
  const [initialState] = React.useState(readDownloaderState);
  const initialSearches = React.useMemo(() => {
    const previousSource = initialState.source ?? "hitomi";
    return {
      [previousSource]: {
        query: initialState.query ?? "",
        searchKey: initialState.searchKey ?? null,
        sort: initialState.sort ?? "default",
      },
      ...initialState.searches,
    };
  }, [initialState]);
  const linkedSource = searchParams.get("source");
  const linkedScope =
    linkedSource === "all" || isDoujinSource(linkedSource)
      ? linkedSource
      : null;
  const linkedArtist = searchParams.get("artist");
  const linkedQuery =
    linkedArtist && linkedScope
      ? buildTagSearchFragment(linkedArtist, "artist", linkedScope)
      : searchParams.get("q");
  const deepLink =
    linkedQuery === null ? null : JSON.stringify([linkedScope, linkedQuery]);
  const [appliedDeepLink, setAppliedDeepLink] = React.useState(deepLink);
  const pendingDeepLink = deepLink !== appliedDeepLink;
  const nativeLinkedQuery = linkedScope === "all" ? null : linkedQuery;
  const clearSearchLink = React.useCallback(() => {
    if (linkedQuery === null && linkedSource === null) return;
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.delete("artist");
        params.delete("q");
        params.delete("source");
        return params;
      },
      { replace: true }
    );
  }, [linkedQuery, linkedSource, setSearchParams]);
  const [initialSource] = React.useState<DoujinSource>(() => {
    if (linkedScope && linkedScope !== "all") return linkedScope;
    return initialState.source && SOURCE_COLORS[initialState.source]
      ? initialState.source
      : "hitomi";
  });

  // One Search tab: 'all' fans out to every source, a provider id searches just
  // that source (with its own sort and Watch). Deep links pin their source.
  const [scope, setScope] = React.useState<SearchScope>(() => {
    if (linkedQuery !== null) return linkedScope ?? initialSource;
    if (searchParams.get("tab") === "unified") return "all";
    return initialState.scope === "all" ||
      (initialState.scope && SOURCE_COLORS[initialState.scope])
      ? initialState.scope
      : "all";
  });

  // The server reports the registered doujin providers; the radio list follows
  // it so new sources appear without UI changes (static fallback while loading).
  const { data: providerList } = useQuery({
    queryKey: ["doujin-providers"],
    queryFn: api.doujinProviders,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const sources = React.useMemo(
    () =>
      providerList && providerList.length > 0
        ? providerList.map((p) => ({ id: p.id, label: p.name }))
        : SOURCE_OPTIONS,
    [providerList]
  );
  const [searchState, dispatchSearch] = React.useReducer(
    gallerySearchReducer,
    undefined,
    () => {
      const saved = initialSearches[initialSource];
      return {
        source: initialSource,
        query: nativeLinkedQuery ?? saved?.query ?? "",
        searchKey:
          nativeLinkedQuery !== null
            ? nativeLinkedQuery.trim() || null
            : saved?.searchKey?.trim() || null,
        sort: offeredSort(initialSource, saved?.sort),
      };
    }
  );
  const { source, query, searchKey, sort } = searchState;
  const onNativeDraft = React.useCallback(
    (next: string) => dispatchSearch({ type: "input", query: next }),
    []
  );
  const onNativeCommit = React.useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      if (trimmed !== linkedQuery?.trim()) clearSearchLink();
      dispatchSearch({ type: "commit", query: trimmed });
    },
    [clearSearchLink, linkedQuery]
  );
  const onNativeSort = React.useCallback(
    (next: DoujinSort) => dispatchSearch({ type: "sort", sort: next }),
    []
  );
  const searches =
    React.useRef<DownloaderStateCache["searches"]>(initialSearches);
  const initialTranslation =
    linkedQuery === null ? (initialState.translation ?? null) : null;
  const translation = React.useRef<TranslationLink | null>(initialTranslation);
  const [translationNotice, setTranslationNotice] =
    React.useState<TranslationNotice | null>(() => {
      const saved = initialTranslation;
      return saved?.to === source
        ? { query: saved.output.query, issues: saved.issues }
        : null;
    });
  const rememberSearch = React.useCallback(() => {
    searches.current = {
      ...searches.current,
      [source]: { query, searchKey, sort },
    };
  }, [source, query, searchKey, sort]);
  const replaceNativeSearch = React.useCallback(
    (nextSource: DoujinSource, nextQuery: string) => {
      rememberSearch();
      translation.current = null;
      setTranslationNotice(null);
      dispatchSearch({
        type: "replace",
        state: {
          source: nextSource,
          query: nextQuery,
          searchKey: nextQuery.trim() || null,
          // The reducer falls back to the default if nextSource lacks this sort.
          sort,
        },
      });
    },
    [rememberSearch, sort]
  );
  const [selected, setSelected] = React.useState<DoujinSearchResult | null>(
    null
  );

  // Unified search (all sources at once). State is isolated from native
  // per-source searches and only runs while its tab is visible.
  const [unifiedSelectedEntry, setUnifiedSelectedEntry] =
    React.useState<UnifiedSearchEntry | null>(null);
  const [unifiedVariantKey, setUnifiedVariantKey] = React.useState<
    string | null
  >(null);

  // Multi-select mode for merged downloads (mirrors the Libraries page). One
  // selection, keyed `${source}:${galleryId}`, serves every scope and tab and
  // survives new searches, so a shortlist can be built across several queries.
  // Click order defines chapter numbering for merges.
  const [selectMode, setSelectMode] = React.useState(false);
  const [mergeOpen, setMergeOpen] = React.useState(false);
  const [mergePending, setMergePending] = React.useState(false);
  const mergePendingRef = React.useRef(false);
  const [mergeItems, setMergeItems] = React.useState<DoujinSearchResult[]>([]);
  const [mergeResult, setMergeResult] =
    React.useState<MergeDownloadResult | null>(null);
  const [selectionHeight, setSelectionHeight] = React.useState(0);
  const [mergeIntoOpen, setMergeIntoOpen] = React.useState(false);

  const {
    setup,
    checkDuplicates,
    duplicateDialog,
    ensureDownloadReady,
    pendingKeys,
    doStartDownload,
  } = useGalleryDownload();
  // Failures win the Downloads tab count (red); otherwise it shows what is moving.
  const downloadSummary = useDownloadSummary();
  const downloadStatus = setup.status;
  // Top-of-page view tabs: search results vs. the download manager queue.
  const [rememberedTab, setRememberedTab] = React.useState<DownloaderTab>(() =>
    initialState.tab !== "search" && isDownloaderTab(initialState.tab)
      ? initialState.tab
      : "search"
  );
  const requestedTab = searchParams.get("tab");
  const tab: DownloaderTab =
    requestedTab === "downloads"
      ? "manager"
      : requestedTab === "recommend" ||
          requestedTab === "watched" ||
          requestedTab === "better-editions"
        ? requestedTab
        : requestedTab !== null || linkedQuery !== null
          ? "search"
          : followingScrollTop !== undefined
            ? "watched"
            : rememberedTab;
  // A tab picked by the URL becomes the remembered one.
  if (rememberedTab !== tab) setRememberedTab(tab);
  // The retired ?tab=unified link opens Search scoped to every source, once
  // per arrival, so the scope can still be changed afterwards.
  const wantsUnified = requestedTab === "unified";
  const [unifiedLinkSeen, setUnifiedLinkSeen] = React.useState(false);
  if (wantsUnified !== unifiedLinkSeen) {
    setUnifiedLinkSeen(wantsUnified);
    if (wantsUnified) setScope("all");
  }
  const searchAll = tab === "search" && scope === "all";
  const searchNative = tab === "search" && scope !== "all";
  const unified = useUnifiedSearch(
    searchAll && !pendingDeepLink,
    linkedScope === "all" ? linkedQuery : null
  );
  const startUnifiedSearch = unified.startSearch;
  const onUnifiedCommit = React.useCallback(
    (nextQuery: string) => {
      if (nextQuery !== linkedQuery?.trim()) clearSearchLink();
      startUnifiedSearch(nextQuery);
    },
    [clearSearchLink, linkedQuery, startUnifiedSearch]
  );
  React.useEffect(() => {
    writeDownloaderState({ tab });
  }, [tab]);
  React.useEffect(() => {
    writeDownloaderState({ scope });
  }, [scope]);
  const setTab = (next: DownloaderTab) => {
    setRememberedTab(next);
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.set("tab", next === "manager" ? "downloads" : next);
        if (params.has("q") || params.has("artist")) {
          params.delete("artist");
          params.delete("q");
          params.delete("source");
        }
        return params;
      },
      { replace: true }
    );
  };
  const searchIdentity = JSON.stringify([source, searchKey, sort]);
  const [pagination, setPagination] = React.useState(() => ({
    identity: searchIdentity,
    page: nativeLinkedQuery !== null ? 1 : Math.max(1, initialState.page ?? 1),
  }));
  const page = pagination.identity === searchIdentity ? pagination.page : 1;
  const setPage = (next: number) =>
    setPagination({ identity: searchIdentity, page: next });
  React.useEffect(() => {
    if (!pendingDeepLink) return;
    // oxlint-disable-next-line react/set-state-in-effect -- a new route query also starts a request or updates the translation refs
    setAppliedDeepLink(deepLink);
    if (linkedQuery === null) return;
    setSelected(null);
    setUnifiedSelectedEntry(null);
    const nextScope = linkedScope ?? source;
    setScope(nextScope);
    if (nextScope === "all") {
      startUnifiedSearch(linkedQuery);
      return;
    }
    setPagination({ identity: searchIdentity, page: 1 });
    replaceNativeSearch(nextScope, linkedQuery);
  }, [
    pendingDeepLink,
    deepLink,
    linkedQuery,
    linkedScope,
    source,
    searchIdentity,
    replaceNativeSearch,
    startUnifiedSearch,
  ]);
  React.useLayoutEffect(() => {
    if (tab === "search" && linkedQuery !== null) {
      document
        .getElementById("main-content")
        ?.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [tab, locationKey, linkedQuery]);
  const searchEhentai = searchNative && source === "ehentai";
  const ehAccount = useEhentaiAccount(searchEhentai);
  const ehentaiNeedsAccount =
    searchEhentai && ehAccount.data?.configured === false;
  const linkedEhentaiArtist =
    searchEhentai && linkedScope === "ehentai" && Boolean(linkedArtist);
  const showEhentaiSetup =
    ehentaiNeedsAccount && (linkedEhentaiArtist || searchKey === null);
  /** One page of the current single-source search, shared by the grid and its pager's prefetch. */
  const searchPageQuery = (targetPage: number) =>
    queryOptions({
      queryKey: queryKeys.doujinSearchPage(source, searchKey, sort, targetPage),
      queryFn:
        searchKey !== null
          ? () =>
              api.doujinSearchPage(
                source,
                searchKey,
                (targetPage - 1) * RESULTS_PAGE_SIZE,
                RESULTS_PAGE_SIZE,
                sort
              )
          : skipToken,
      staleTime: QUERY_STALE_TIME.DOUJIN_PROVIDER,
    });
  const {
    data: searchResponse,
    isFetching,
    isError: searchFailed,
    error: searchError,
    refetch: retrySearch,
  } = useQuery({
    ...searchPageQuery(page),
    enabled:
      searchNative &&
      !pendingDeepLink &&
      searchKey !== null &&
      searchKey.trim().length > 0 &&
      (!linkedEhentaiArtist || (!ehentaiNeedsAccount && !ehAccount.isPending)),
    // While a new search loads the grid keeps the previous results instead of blanking.
    placeholderData: keepPreviousData,
  });
  // The previous grid stays mounted while a new query loads; it is dimmed and inert until then.
  const showingStaleResults = searchNative && isFetching && !!searchResponse;
  const results = searchResponse?.items;
  const pageItems = results ?? EMPTY_GALLERIES;

  // Galleries with a completed download task — powers the duplicate badges.
  // The downloads context invalidates this key when a task completes.
  const { data: completed } = useQuery({
    queryKey: queryKeys.downloadsCompleted(),
    queryFn: api.downloadsCompleted,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const downloadedAt = React.useMemo(
    () =>
      new Map(
        (completed ?? []).map((k) => [
          `${k.source}:${k.galleryId}`,
          k.finishedAt,
        ])
      ),
    [completed]
  );
  const downloadedResetKey = React.useMemo(() => {
    if (!completed) return null;
    let latest = "";
    for (const item of completed)
      if ((item.finishedAt ?? "") > latest) latest = item.finishedAt ?? "";
    return `${completed.length}:${latest}`;
  }, [completed]);

  // Saved watches correspond to the committed search represented by the visible
  // results, never to edits that have not been submitted yet.
  const { data: watches, refetch: refetchWatches } = useQuery({
    // Search and Following never show a watch's latest finds.
    queryKey: queryKeys.watchedSearchSummaries(),
    queryFn: api.watchedSearchSummaries,
    // toggleWatch refetches after add/remove and the cache survives tab
    // switches — no polling, and no fetch while neither view needs it.
    enabled: tab === "search" || tab === "watched",
  });
  const watchedQuery = searchKey?.trim() ?? "";
  const currentWatch = (watches ?? []).find((w) =>
    sameWatch(w, { source, query: watchedQuery })
  );
  const watchAccountReason = useWatchAccountReason(
    searchNative ? [source] : []
  );

  // Watch follows one search on every source it can: the single source in
  // single-source scope, or each followable lane's own query in All sources.
  const [watchPending, setWatchPending] = React.useState(false);
  async function toggleWatches(
    targets: { source: DoujinSource; query: string }[],
    label: string
  ) {
    if (!targets.length || watchPending) return;
    const existing = targets.map((t) =>
      (watches ?? []).find((w) => sameWatch(w, t))
    );
    const watchingAll = existing.every(Boolean);
    const where = targets.map((t) => SOURCE_LABELS[t.source]).join(" and ");
    setWatchPending(true);
    try {
      if (watchingAll) {
        await settleAll(
          existing.flatMap((watch) =>
            watch ? [api.removeWatchedSearch(watch.id, watch.revision)] : []
          )
        );
        toast({
          tone: "info",
          title: "Unwatched",
          description: `“${label}” on ${where} will no longer be checked.`,
        });
      } else {
        await settleAll(
          targets.flatMap((target, i) =>
            existing[i]
              ? []
              : [api.addWatchedSearch(target.source, target.query)]
          )
        );
        toast({
          tone: "success",
          title: "Watching search",
          description: `New finds for “${label}” on ${where} appear in Following. Discord notifications depend on your settings.`,
          action: { label: "Open Following", onClick: () => setTab("watched") },
        });
      }
    } catch (e) {
      toast({
        tone: "danger",
        title: "Could not update watches",
        description: e instanceof Error ? e.message : String(e),
      });
    } finally {
      await refetchWatches().catch(() => undefined);
      void qc.invalidateQueries({ queryKey: queryKeys.watchedGalleryFeed() });
      setWatchPending(false);
    }
  }

  // The Following tab label carries the unreviewed count while another tab is open.
  const { data: inboxCount } = useQuery({
    queryKey: queryKeys.watchedGalleryFeed("inbox-count"),
    queryFn: ({ signal }) =>
      api.watchedGalleryFeed(
        { view: "inbox", offset: 0, limit: 1 },
        { signal }
      ),
    select: (feed) => feed.inboxCount,
    enabled: tab !== "watched",
    staleTime: 60_000,
    refetchInterval: 120_000,
  });
  const selection = useGallerySelection();
  const watchedFeed = useWatchedFeed(tab, selection.remove);
  const {
    galleryFeed,
    feedItems,
    knownDiscoveries,
    feedPageItems,
    reviewingKeys,
    reviewDiscoveries,
  } = watchedFeed;
  const displayInboxCount =
    tab === "watched" ? (galleryFeed?.inboxCount ?? inboxCount) : inboxCount;
  const selectionView = React.useMemo(
    () =>
      resolveGallerySelection(
        selection.chosen,
        results ?? EMPTY_GALLERIES,
        feedItems,
        knownDiscoveries
      ),
    [selection.chosen, results, feedItems, knownDiscoveries]
  );
  const selectedGalleries = selection.keys,
    selectedItems = selectionView.items,
    reviewableSelectedItems = selectionView.reviewable;
  const toggleGallerySelect = selection.toggle;
  const recommendations = useRecommendations(tab);
  const {
    recsLoading,
    recsRefreshing,
    ownedKeys,
    visibleRecs,
    pendingKeys: recPendingKeys,
    feedbackItem,
    setFeedbackItem,
    feedbackQuery,
    updateFeedback,
    doDismissGallery,
    recLibraryPending,
  } = recommendations;

  React.useEffect(() => {
    // Debounced so typing a long query does not serialize to sessionStorage on
    // every keystroke; the timer resets per change and clears on unmount.
    const t = window.setTimeout(() => {
      searches.current = {
        ...searches.current,
        [source]: { query, searchKey, sort },
      };
      writeDownloaderState({
        source,
        query,
        searchKey,
        sort,
        page,
        searches: searches.current,
        translation: translation.current,
      });
    }, 300);
    return () => window.clearTimeout(t);
  }, [source, query, searchKey, sort, page]);

  const openMergedDownload = React.useCallback(
    (items: DoujinSearchResult[]) => {
      if (!items.length) return;
      // Snapshot click order so successful requests never shift remaining chapters.
      setMergeItems(items);
      setMergeResult(null);
      setMergeOpen(true);
    },
    []
  );
  const [mergeIntoItems, setMergeIntoItems] = React.useState<
    DoujinSearchResult[] | null
  >(null);
  const openMergeInto = React.useCallback((items: DoujinSearchResult[]) => {
    if (!items.length) return;
    setMergeIntoItems(items);
    setMergeIntoOpen(true);
  }, []);
  const clearSelection = selection.clear;
  const toggleSelectMode = React.useCallback(
    () => setSelectMode((current) => !current),
    []
  );
  const cancelSelection = React.useCallback(() => {
    clearSelection();
    setSelectMode(false);
  }, [clearSelection]);
  const handleStartDownload = React.useCallback(
    (item: DoujinSearchResult) => {
      void doStartDownload(item);
    },
    [doStartDownload]
  );

  // ---------------- unified search selection ----------------
  // An edition group is selected when any of its variants is; selecting it
  // snapshots the stable primary. Picking a variant in the detail modal
  // re-points that group in place, so click order (merge chapters) holds.
  const toggleGroupSelection = selection.toggleGroup;
  const toggleUnifiedGroup = React.useCallback(
    (entry: UnifiedSearchEntry) =>
      toggleGroupSelection(entryKeys(entry), webVariant(entry, null)),
    [toggleGroupSelection]
  );
  const unifiedSelectedIds = React.useMemo(
    () =>
      new Set(
        unified.entries
          .filter((e) => entryKeys(e).some((k) => selection.keys.has(k)))
          .map((e) => e.entryId)
      ),
    [unified.entries, selection.keys]
  );
  const openUnifiedEntry = React.useCallback((entry: UnifiedSearchEntry) => {
    setUnifiedSelectedEntry(entry);
    setUnifiedVariantKey(`${entry.primary.source}:${entry.primary.galleryId}`);
    setSelected(null);
  }, []);
  const unifiedCommittedRef = React.useRef(unified.committed);
  React.useEffect(() => {
    if (unifiedCommittedRef.current === unified.committed) return;
    unifiedCommittedRef.current = unified.committed;
    setUnifiedSelectedEntry(null);
    setUnifiedVariantKey(null);
  }, [unified.committed]);
  const showSelection =
    (tab === "search" || tab === "recommend" || tab === "watched") &&
    (selectMode || selectedGalleries.size > 0);
  // Queue each chosen gallery on its own, one at a time so duplicate reviews never stack up.
  const downloadingEach = React.useRef(false);
  async function downloadEach(items: DoujinSearchResult[]) {
    if (!items.length || downloadingEach.current || !ensureDownloadReady())
      return;
    downloadingEach.current = true;
    try {
      for (const item of items) await doStartDownload(item);
      selection.clear();
      setSelectMode(false);
    } finally {
      downloadingEach.current = false;
    }
  }
  // All sources selects whole edition groups; a group counts once whichever variant was picked.
  const pageSelectable = React.useMemo<DoujinSearchResult[]>(
    () =>
      searchAll
        ? unified.entries
            .filter((e) => !unifiedSelectedIds.has(e.entryId))
            .map((e) => webVariant(e, null))
        : tab === "search"
          ? pageItems
          : tab === "recommend"
            ? visibleRecs
            : tab === "watched"
              ? feedPageItems
              : EMPTY_GALLERIES,
    [
      searchAll,
      unified.entries,
      unifiedSelectedIds,
      tab,
      pageItems,
      visibleRecs,
      feedPageItems,
    ]
  );
  // Stable handlers + a memoized actions object keep the (memoized) selection
  // bars from re-rendering their shortlist on every keystroke or poll.
  const downloadSelected = useStableHandler(
    () => void downloadEach(selectedItems)
  );
  const selectAllOnPage = useStableHandler(() =>
    selection.addMany(pageSelectable)
  );
  const mergeSelected = useStableHandler(() =>
    openMergedDownload(selectedItems)
  );
  const mergeSelectedInto = useStableHandler(() =>
    openMergeInto(selectedItems)
  );
  const hasPageSelectable = pageSelectable.length > 0;
  const allPageSelected = searchAll
    ? unified.entries.length > 0 && pageSelectable.length === 0
    : pageSelectable.length > 0 &&
      pageSelectable.every((item) => selectedGalleries.has(galleryKey(item)));
  const selectAllLabel = searchAll
    ? "Select all loaded"
    : tab === "recommend"
      ? "Select all shown"
      : "Select all on page";
  const selectionDestination = React.useMemo(
    () => <DownloadDestination setup={setup} />,
    [setup]
  );
  const dismissSelected = useStableHandler(
    () => void reviewDiscoveries(reviewableSelectedItems, true)
  );
  const reviewableCount = reviewableSelectedItems.length;
  const allSelectedReviewable = reviewableCount === selectedItems.length;
  const dismissPending = reviewingKeys.size > 0;
  const selectionActions = React.useMemo<GallerySelectionActions>(
    () => ({
      items: selectedItems,
      onDownloadEach: downloadSelected,
      onSelectAll: hasPageSelectable ? selectAllOnPage : undefined,
      allSelected: allPageSelected,
      selectAllLabel,
      destination: selectionDestination,
      onMerge: mergeSelected,
      onMergeInto: mergeSelectedInto,
      onRemove: toggleGallerySelect,
      onClear: clearSelection,
      onCancel: cancelSelection,
      // Following is a triage queue: dismissing a batch sits with the other batch actions.
      dismiss:
        tab === "watched"
          ? {
              label: allSelectedReviewable
                ? "Dismiss selected"
                : `Dismiss ${reviewableCount} in Inbox`,
              count: reviewableCount,
              pending: dismissPending,
              onDismiss: dismissSelected,
            }
          : undefined,
    }),
    [
      selectedItems,
      downloadSelected,
      hasPageSelectable,
      selectAllOnPage,
      allPageSelected,
      selectAllLabel,
      selectionDestination,
      mergeSelected,
      mergeSelectedInto,
      toggleGallerySelect,
      clearSelection,
      cancelSelection,
      tab,
      allSelectedReviewable,
      reviewableCount,
      dismissPending,
      dismissSelected,
    ]
  );

  /** Queue only unfinished entries, keeping failed items and all merge inputs. */
  async function doMergedDownload(folder: string, numbers: (number | null)[]) {
    if (
      mergePendingRef.current ||
      !ensureDownloadReady() ||
      setup.format !== "cbz"
    )
      return;
    if (!mergeItems.length) return;
    mergePendingRef.current = true;
    setMergePending(true);
    const queuedKeys = [...(mergeResult?.queuedKeys ?? [])];
    const skippedKeys = [...(mergeResult?.skippedKeys ?? [])];
    const settled = new Set([...queuedKeys, ...skippedKeys]);
    const failures: MergeDownloadResult["failures"] = [];
    try {
      const approved = await checkDuplicates(
        mergeItems.filter(
          (item) => !settled.has(`${item.source}:${item.galleryId}`)
        )
      );
      if (approved === null) return;
      const items = mergeItems.flatMap((item, i) => {
        const key = `${item.source}:${item.galleryId}`;
        return settled.has(key)
          ? []
          : [
              {
                source: item.source,
                galleryId: item.galleryId,
                url: item.url,
                chapter: numbers[i] ?? undefined,
                allowDuplicate: approved.has(key),
              },
            ];
      });
      const result = await api.startMergedDownloads({
        mergeFolder: folder,
        items,
      });
      void qc.invalidateQueries({ queryKey: ["downloads"] });
      for (const item of result.items) {
        const key = `${item.source}:${item.galleryId}`;
        if (item.id !== undefined) {
          queuedKeys.push(key);
          settled.add(key);
        } else if (
          item.error === "already-downloaded" ||
          item.error === "already-queued"
        ) {
          skippedKeys.push(key);
          settled.add(key);
        } else
          failures.push({
            key,
            message: downloadErrorHelp(item.error ?? "Could not queue download")
              .message,
          });
      }
      setMergeResult({ queuedKeys, skippedKeys, failures });
      selection.remove(settled);
      if (!failures.length) {
        setSelectMode(false);
        setMergeOpen(false);
        toast({
          tone: queuedKeys.length ? "success" : "info",
          title: queuedKeys.length
            ? "Merged downloads queued"
            : "Galleries already owned or queued",
          description: `${queuedKeys.length} queued${skippedKeys.length ? ` · ${skippedKeys.length} already owned or queued` : ""} → “${folder}”`,
        });
      }
    } catch (error) {
      toast({
        tone: "danger",
        title: "Could not check selected galleries",
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      mergePendingRef.current = false;
      setMergePending(false);
    }
  }

  /**
   * Run a fresh search for a single tag/artist clicked in the details card.
   * Replaces the search bar with just that fragment and commits it immediately,
   * then closes the modal so the new results are visible. The fragment is built
   * for the gallery's own source, so jump to that source's search tab — the
   * details card also opens from the For you tab, where the active source
   * may be the other one.
   */
  function searchTagFragment(
    fragment: string,
    nextScope: SearchScope = source
  ) {
    const trimmed = fragment.trim();
    if (!trimmed) return;
    if (nextScope === "all") {
      // A shared filter from an All-sources result keeps searching every source.
      startUnifiedSearch(trimmed);
      setUnifiedSelectedEntry(null);
    } else replaceNativeSearch(nextScope, trimmed);
    setScope(nextScope);
    setTab("search");
    setSelected(null);
  }

  // Translate the active query on every switch; review losses before searching.
  function switchSource(next: DoujinSource) {
    if (next === source) return;
    rememberSearch();
    const translated = switchProviderSearch(
      { query, searchKey, sort },
      source,
      next,
      translation.current
    );
    translation.current = translated.link;
    setTranslationNotice({
      query: translated.search.query,
      issues: translated.issues,
    });
    dispatchSearch({
      type: "replace",
      state: { ...translated.search, source: next },
    });
  }

  /** Moving between scopes carries a typed-but-unsent query along instead of dropping it. */
  const changeScope = useStableHandler((next: SearchScope) => {
    if (next === scope) return;
    // A consumed deep link must not overwrite a later scope on refresh.
    clearSearchLink();
    if (next === "all") {
      if (!unified.draft.trim() && query.trim()) unified.setDraft(query.trim());
      setScope("all");
      return;
    }
    const carried =
      scope === "all" && !query.trim() && unified.draft.trim()
        ? unified.draft
        : null;
    if (next !== source) switchSource(next);
    if (carried) onNativeDraft(carried);
    setScope(next);
  });
  const scopeItems = React.useMemo<{ id: SearchScope; label: string }[]>(
    () => [
      { id: "all", label: "All sources" },
      ...sources.map((item) => ({ id: item.id, label: item.label })),
    ],
    [sources]
  );

  const resultCount = searchResponse?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(resultCount / RESULTS_PAGE_SIZE));
  const curPage = Math.min(page, pageCount);

  // Hovering or focusing Next warms that page, so clicking it shows results at once.
  const prefetchNextPage = () => {
    if (curPage >= pageCount || searchKey === null || !searchKey.trim()) return;
    void qc.prefetchQuery(searchPageQuery(curPage + 1));
  };

  function changePage(nextPage: number) {
    setPage(nextPage);
    document.querySelector("main")?.scrollTo({ top: 0 });
  }
  const matchItems = React.useMemo(
    () =>
      searchAll
        ? unified.entries.flatMap((e) =>
            e.variants.map((v) => webVariant(e, `${v.source}:${v.galleryId}`))
          )
        : tab === "search"
          ? pageItems
          : tab === "recommend"
            ? visibleRecs
            : tab === "watched"
              ? feedPageItems
              : [],
    [searchAll, unified.entries, tab, pageItems, visibleRecs, feedPageItems]
  );
  // Incremental per-gallery check: cached galleries (including 0-match results) skip network calls within TTL.
  const reportsByKey = useLibraryMatchReports(matchItems, {
    resetKey: downloadedResetKey,
    ttlMs: 60_000,
  });
  const libraryMatches = React.useMemo(() => {
    const verdicts = new Map<string, ReturnType<typeof libraryMatchFor>>(
      Array.from(reportsByKey, ([key, report]) => [
        key,
        libraryMatchFor(report),
      ])
    );
    // A Following find checked against the library when it arrived keeps that
    // verdict even though feed rows carry no tags for a fresh check.
    for (const item of galleryFeed?.items ?? []) {
      const key = `${item.source}:${item.galleryId}`;
      if (item.betterEditionOf && !verdicts.get(key))
        verdicts.set(key, "better");
    }
    return verdicts;
  }, [reportsByKey, galleryFeed]);
  function unifiedOwnership(entry: UnifiedSearchEntry) {
    // Every variant is inspected, but only exact source+galleryId matches claim ownership.
    const primaryKey = `${entry.primary.source}:${entry.primary.galleryId}`;
    const variantKeys = entry.variants
      .map((v) => `${v.source}:${v.galleryId}`)
      .filter((k) => k !== primaryKey);
    return galleryOwnership(
      [primaryKey, ...variantKeys],
      libraryMatches,
      downloadedAt,
      ownedKeys
    );
  }

  const ownershipFor = (item: DoujinSearchResult) =>
    galleryOwnership(
      [galleryKey(item)],
      libraryMatches,
      downloadedAt,
      ownedKeys
    );
  /** The confirmed library copy behind an "In library" gallery, for the detail modal. */
  const libraryCopyFor = (key: string) =>
    reportsByKey
      .get(key)
      ?.matches.find(
        (match) => match.confirmed && match.status === "In library"
      );

  // Only the visible tab's grid drives the FLIP pass, so background polls of
  // another tab (Following refreshes every minute) never trigger a layout scan.
  // The Downloads tab animates its own rows through its own queue motion hook.
  const motionGalleries =
    tab === "search"
      ? searchAll
        ? null
        : pageItems
      : tab === "recommend"
        ? visibleRecs
        : tab === "watched"
          ? feedPageItems
          : EMPTY_GALLERIES;
  const motionEntries = searchAll ? unified.entries : null;
  const galleryMotionKey = React.useMemo(
    () =>
      `${tab}:${searchAll}:${motionEntries ? motionEntries.map((entry) => entry.entryId).join(",") : (motionGalleries ?? EMPTY_GALLERIES).map((item) => `${item.source}:${item.galleryId}`).join(",")}:${selectMode}`,
    [tab, searchAll, motionGalleries, motionEntries, selectMode]
  );
  // Download rows animate in their own queue; a tab or scope switch is the
  // tab panel's to animate, and streamed cards only append.
  const galleryMotionRef = useDownloaderTransitions(
    galleryMotionKey,
    "[data-gallery-motion-id], [data-gallery-shortlist-id]",
    {
      context: `${tab}:${searchAll}`,
      streaming: searchAll && unified.status !== "idle",
    }
  );

  // Watch targets: the single source, or every lane of an All-sources search
  // that ran and can be followed (only Doujin Providers declaring `watch`).
  const nativeWatchTargets =
    !canWatchDoujinSource(source) || !watchedQuery
      ? []
      : [{ source, query: watchedQuery }];
  const unifiedWatchTargets = React.useMemo(
    () =>
      unified.providers.flatMap((p) =>
        p.watchQuery ? [{ source: p.source, query: p.watchQuery }] : []
      ),
    [unified.providers]
  );
  const unifiedWatching = React.useMemo(
    () =>
      unifiedWatchTargets.length > 0 &&
      unifiedWatchTargets.every((t) =>
        (watches ?? []).some((w) => sameWatch(w, t))
      ),
    [unifiedWatchTargets, watches]
  );
  const unifiedWatchNames = unifiedWatchTargets
    .map((t) => SOURCE_LABELS[t.source])
    .join(" and ");
  const searchInControl = React.useMemo(
    () => (
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <span aria-hidden="true" className="text-sm font-medium text-muted">
          Search in
        </span>
        <SegmentedControl
          items={scopeItems}
          value={scope}
          onChange={changeScope}
          label="Search in"
          className="max-w-full"
          itemClassName="min-h-9 px-3 text-xs sm:text-sm max-lg:min-h-11"
        />
      </div>
    ),
    [scopeItems, scope, changeScope]
  );
  // Every gallery grid tab shares the page's downloads, ownership and selection.
  const galleryGrid: GalleryGridProps = {
    onOpen: setSelected,
    onDownload: handleStartDownload,
    downloadStatus,
    startingKeys: pendingKeys,
    ownershipFor,
    selectMode,
    onToggleSelectMode: toggleSelectMode,
    selectedKeys: selectedGalleries,
    onToggleSelect: toggleGallerySelect,
    selectionActions,
    showSelection,
  };

  return (
    <div
      ref={galleryMotionRef}
      className={cn(
        "flex flex-col gap-4",
        showSelection &&
          "pb-[calc(var(--selection-tray-height,0px)+1rem)] lg:pb-0"
      )}
      style={selectionTrayStyle(selectionHeight)}
    >
      <PageHeader
        icon={<Compass className="h-5 w-5" />}
        title="Discover galleries"
        subtitle={
          tab === "manager"
            ? "Follow each download from the queue into your Kavita library."
            : undefined
        }
      />
      {/* The folder is shown where downloads start (selection bar, gallery details);
          up here it only appears when it needs fixing before anything can download. */}
      {tab !== "manager" &&
        (downloadStatus === "missing" || downloadStatus === "error") && (
          <DownloadDestination setup={setup} />
        )}

      <SegmentedTabs
        items={[
          { id: "search" as const, label: "Search" },
          { id: "recommend" as const, label: "For you" },
          {
            id: "watched" as const,
            label: displayInboxCount
              ? `Following (${displayInboxCount})`
              : "Following",
          },
          { id: "better-editions" as const, label: "Better editions" },
          {
            id: "manager" as const,
            label: "Downloads",
            count:
              downloadSummary.failed || downloadSummary.inProgress || undefined,
            alert: downloadSummary.failed > 0,
          },
        ]}
        value={tab}
        onChange={setTab}
        onItemIntent={(id) => {
          if (id === "manager") preloadDownloadManager();
        }}
        label="Discover sections"
        panelId="downloader-panel"
        className="sticky top-0 z-10 self-start bg-background"
      />
      <TabPanel
        value={tab}
        id="downloader-panel"
        role="tabpanel"
        aria-labelledby={`downloader-panel-tab-${tab}`}
      >
        {tab === "search" && (
          <>
            {searchAll ? (
              <UnifiedSearchTab
                unified={unified}
                onStartSearch={onUnifiedCommit}
                scopeControl={searchInControl}
                watchControl={
                  <WatchSearchButton
                    watching={unifiedWatching}
                    pending={watchPending || unified.status !== "idle"}
                    disabledReason={
                      unified.status === "idle" &&
                      unified.providers.length > 0 &&
                      unifiedWatchTargets.length === 0
                        ? "None of these sources' searches ran, so there's nothing to watch."
                        : undefined
                    }
                    note={unifiedWatchTargets
                      .map((t) => watchRequestLimitWarning(t.source))
                      .find(Boolean)}
                    title={
                      unifiedWatching
                        ? `Stop watching “${unified.committed}” on ${unifiedWatchNames}`
                        : `Watch “${unified.committed}” on ${unifiedWatchNames}; new finds land in Following`
                    }
                    onToggle={() =>
                      void toggleWatches(
                        unifiedWatchTargets,
                        unified.committed ?? ""
                      )
                    }
                  />
                }
                onOpenEntry={openUnifiedEntry}
                onDownload={handleStartDownload}
                downloadStatus={downloadStatus}
                startingKeys={pendingKeys}
                ownershipFor={unifiedOwnership}
                selectedEntryIds={unifiedSelectedIds}
                onToggleGroup={toggleUnifiedGroup}
                selectMode={selectMode}
                onToggleSelectMode={toggleSelectMode}
                selectionActions={selectionActions}
                showSelection={showSelection}
              />
            ) : (
              <NativeSearchSection
                {...galleryGrid}
                source={source}
                query={query}
                searchKey={searchKey}
                sort={sort}
                translationNotice={translationNotice}
                scopeControl={searchInControl}
                onDraftChange={onNativeDraft}
                onCommit={onNativeCommit}
                onSortChange={onNativeSort}
                showEhentaiSetup={showEhentaiSetup}
                results={results}
                resultCount={resultCount}
                isFetching={isFetching}
                showingStaleResults={showingStaleResults}
                searchFailed={searchFailed}
                searchError={searchError}
                onRetry={() => void retrySearch()}
                page={curPage}
                pageCount={pageCount}
                onPageChange={changePage}
                onNextPageIntent={prefetchNextPage}
                watchControl={
                  <WatchSearchButton
                    watching={!!currentWatch}
                    pending={watchPending}
                    disabledReason={
                      !canWatchDoujinSource(source)
                        ? `Watching isn’t available for ${SOURCE_LABELS[source]}.`
                        : currentWatch
                          ? undefined
                          : watchAccountReason(source)
                    }
                    note={watchRequestLimitWarning(source)}
                    title={
                      currentWatch
                        ? `Stop watching “${watchedQuery}”`
                        : `Watch “${watchedQuery}” on ${SOURCE_LABELS[source]}; new finds land in Following`
                    }
                    onToggle={() =>
                      void toggleWatches(nativeWatchTargets, watchedQuery)
                    }
                  />
                }
              />
            )}
          </>
        )}

        {/* Daily recommendations */}
        {tab === "recommend" && (
          <RecommendationsTab
            {...galleryGrid}
            recommendations={recommendations}
          />
        )}

        {/* The inbox leads; watch upkeep lives in a side sheet. */}
        {tab === "watched" && (
          <FollowingTab
            {...galleryGrid}
            feed={watchedFeed}
            watches={watches}
            searchScopes={scopeItems}
            followingEntry={followingEntry}
            followingScrollTop={followingScrollTop}
            onOpenSearch={(src, q) => searchTagFragment(q, src)}
          />
        )}
        {tab === "better-editions" && (
          <BetterEditionsTab
            onOpen={setSelected}
            onDownload={handleStartDownload}
            downloadSetup={downloadStatus}
            pendingKeys={pendingKeys}
          />
        )}

        {/* Download manager — own component so live task ticks never re-render the page */}
        {tab === "manager" && (
          <React.Suspense fallback={<DownloadsSkeleton />}>
            <ManagerTab />
          </React.Suspense>
        )}

        {/* Each lazy modal suspends alone, so loading one never blanks the tab behind it. */}
        {/* Merged download confirm — reachable from both results grids */}
        <React.Suspense fallback={null}>
          {mergeOpen && mergeItems.length > 0 && (
            <MergeDownloadDialog
              items={mergeItems}
              defaultFolder={folderNameFrom(mergeItems[0].title ?? "")}
              onClose={() => setMergeOpen(false)}
              onConfirm={(folder, numbers) =>
                void doMergedDownload(folder, numbers)
              }
              setup={setup}
              pending={mergePending}
              result={mergeResult}
            />
          )}
        </React.Suspense>

        {/* Merge selected galleries into an existing Kavita series */}
        <React.Suspense fallback={null}>
          {mergeIntoOpen && mergeIntoItems && mergeIntoItems.length > 0 && (
            <MergeIntoSeriesDialog
              items={mergeIntoItems}
              onClose={() => setMergeIntoOpen(false)}
              onQueued={(keys) => {
                const queued = new Set(keys);
                selection.remove(queued);
                setSelectMode(false);
              }}
              setup={setup}
            />
          )}
        </React.Suspense>

        <React.Suspense fallback={null}>
          {feedbackItem && (
            <GalleryFeedbackDialog
              item={feedbackItem}
              feedback={feedbackQuery.data}
              pending={
                recPendingKeys.has(galleryKey(feedbackItem)) ||
                recsRefreshing ||
                recLibraryPending !== null ||
                recsLoading
              }
              onClose={() => setFeedbackItem(null)}
              onAction={(request) => void updateFeedback(request)}
              onDismiss={() => void doDismissGallery(feedbackItem)}
            />
          )}
        </React.Suspense>

        {/* Gallery detail modal */}
        <React.Suspense fallback={null}>
          {selected && (
            <GalleryDetailModal
              item={selected}
              onClose={() => setSelected(null)}
              checking={pendingKeys.has(
                `${selected.source}:${selected.galleryId}`
              )}

              downloaded={
                downloadedAt.has(`${selected.source}:${selected.galleryId}`) ||
                libraryMatches.get(
                  `${selected.source}:${selected.galleryId}`
                ) === "owned" ||
                ownedKeys.has(`${selected.source}:${selected.galleryId}`)
              }
              inLibrary={
                libraryMatches.get(
                  `${selected.source}:${selected.galleryId}`
                ) === "owned"
              }
              libraryMatch={libraryCopyFor(
                `${selected.source}:${selected.galleryId}`
              )}
              setup={setup}
              onDownload={() => {
                void doStartDownload(selected);
              }}
              onSearchTag={searchTagFragment}
            />
          )}
        </React.Suspense>

        {/* Unified search detail: one entry, a selectable real source per variant */}
        <React.Suspense fallback={null}>
          {unifiedSelectedEntry &&
            (() => {
              const key =
                unifiedVariantKey ??
                `${unifiedSelectedEntry.primary.source}:${unifiedSelectedEntry.primary.galleryId}`;
              const item = webVariant(unifiedSelectedEntry, key);
              const variants =
                unifiedSelectedEntry.variants.length > 1
                  ? unifiedSelectedEntry.variants.map((v) => ({
                      item: webVariant(
                        unifiedSelectedEntry,
                        `${v.source}:${v.galleryId}`
                      ),
                      position: v.providerPosition,
                    }))
                  : undefined;
              return (
                <GalleryDetailModal
                  item={item}
                  variants={variants}
                  selectedVariantKey={key}
                  onSelectVariant={(v) => {
                    setUnifiedVariantKey(`${v.source}:${v.galleryId}`);
                    // Re-point the group's download target; never queues both copies.
                    selection.replaceGroup(entryKeys(unifiedSelectedEntry), v);
                  }}
                  onClose={() => setUnifiedSelectedEntry(null)}
                  checking={pendingKeys.has(key)}
                  downloaded={
                    downloadedAt.has(key) ||
                    libraryMatches.get(key) === "owned" ||
                    ownedKeys.has(key)
                  }
                  inLibrary={libraryMatches.get(key) === "owned"}
                  libraryMatch={libraryCopyFor(key)}
                  setup={setup}
                  onDownload={() => {
                    void doStartDownload(item);
                  }}
                  onSearchTag={searchTagFragment}
                  searchAcrossSources
                />
              );
            })()}
        </React.Suspense>
      </TabPanel>
      {showSelection && (
        <GallerySelectionBar
          {...selectionActions}
          mobile
          onHeightChange={setSelectionHeight}
        />
      )}
      {duplicateDialog}
    </div>
  );
}
