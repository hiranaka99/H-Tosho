import * as React from "react";
import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "react-router";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  House,
  Link2,
  Loader2,
  RefreshCw,
  ShieldQuestion,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import type { DoujinSearchResult } from "../lib/api/doujin";
import { downloadsCompleted } from "../lib/api/downloads";
import { watchedGalleryFeed } from "../lib/api/following";
import {
  betterEditionWaitingCount,
  homeActivity,
  homeMatches,
  homeUpdates,
  refreshMatchedSeries,
  scanMatchable,
  type HomeMatches,
  type HomeUpdates,
  type MatchSuggestion,
  type MatchUpdate,
} from "../lib/api/home";
import {
  cancelJob,
  enqueue,
  jobs as fetchJobs,
  type Job,
} from "../lib/api/jobs";
import { lowConfidenceCount } from "../lib/api/libraries";
import { series } from "../lib/api/series";
import { cn, timeAgo, toIsoUtc } from "../lib/utils";
import { toast } from "../lib/toast";
import { useNowUntil } from "../lib/useNow";
import { useStableCallback } from "../lib/useStableCallback";
import { useDownloadSummary } from "../lib/DownloadsContext";
import { Button, PageHeader, Spinner } from "../components/ui";
import { libraryMatchFor, type GalleryOwnership } from "./downloader/ownership";
import { QUERY_STALE_TIME, queryKeys } from "../lib/queryKeys";
import { BETTER_EDITIONS_TAB } from "../lib/betterEditions";
import { currentKavita } from "../lib/identifyCurrent";
import { isIdentifyCurrentLoading } from "../lib/identifyGating";
const IdentifyModal = React.lazy(() =>
  import("../components/IdentifyModal").then((m) => ({
    default: m.IdentifyModal,
  }))
);
const GalleryDetailModal = React.lazy(() =>
  import("./downloader/GalleryDetailModal").then((m) => ({
    default: m.GalleryDetailModal,
  }))
);
const GalleryFeedbackDialog = React.lazy(() =>
  import("../components/RecommendationFeedback").then((m) => ({
    default: m.GalleryFeedbackDialog,
  }))
);
import { useGalleryDownload } from "./downloader/useGalleryDownload";
import { useRecommendations } from "./downloader/useRecommendations";
import { useLibraryMatchReports } from "./downloader/useLibraryMatches";
import {
  isActive,
  isEditableTarget,
  liveTask,
  queuedTask,
} from "./home/helpers";
import type { JobType } from "../../../server/src/contracts/jobs";
import { readField } from "../../../server/src/contracts/guards";
import { findKey } from "./downloader/followingFeedCache";
import {
  PrefetchLink,
  SectionLink,
  TriageUndoBar,
  notifyError,
} from "./home/parts";
import {
  HOME_FEED_LIMIT,
  TRIAGE_KEY,
  useFindTriage,
  useMatchTriage,
  useUpdateTriage,
} from "./home/useHomeTriage";
import {
  MatchesSection,
  ScanButton,
  rejectedSummary,
  type ScanState,
} from "./home/MatchesSection";
import { UpdatesSection, dismissedUpdateSummary } from "./home/UpdatesSection";
import {
  FollowingSection,
  dismissedFindsSummary,
} from "./home/FollowingSection";
import { RecommendationsSection } from "./home/RecommendationsSection";
import { ActivitySection } from "./home/ActivitySection";

/** A scan older than this has missed its daily run. */
const STALE_SCAN_MS = 36 * 3_600_000;
/**
 * Home's own lists refresh this often. A Task's progress comes from the Task
 * list the Settle tracker polls, and its Settle refreshes what it changed, so
 * nothing here polls faster while a scan or check runs. Unchanged lists
 * revalidate as `304 Not Modified`.
 */
const HOME_POLL_MS = 60_000;
/** Library checks for Home's galleries stay fresh this long; a completed download resets them. */
const LIBRARY_MATCH_TTL_MS = 5 * 60_000;
const SCAN_TYPES: readonly JobType[] = ["scan-matchable", "scan-downloaded"];
const REFRESH_TYPES: readonly JobType[] = ["refresh-matched"];
const NONE: readonly never[] = [];

type WaitingItem = {
  key: string;
  label: string;
  icon: LucideIcon;
  tone?: "warning" | "danger";
  to: string;
  mobileOnly?: boolean;
  spin?: boolean;
};

function CandidateReview({
  item,
  onClose,
}: {
  item: MatchSuggestion;
  onClose: () => void;
}) {
  const current = useQuery({
    queryKey: queryKeys.series(item.seriesId),
    queryFn: ({ signal }) => series(item.seriesId, { signal }),
  });
  return (
    <IdentifyModal
      seriesId={item.seriesId}
      initialCandidate={item.candidate}
      current={currentKavita(current.data, item.name)}
      currentLoading={isIdentifyCurrentLoading({
        isPending: current.isPending,
        isFetching: current.isFetching,
        hasData: current.data !== undefined,
      })}
      currentError={current.isError ? current.error.message : null}
      onRetryCurrent={() => {
        void current.refetch();
      }}
      match={current.data?.match ?? null}
      currentCover={item.cover}
      onClose={onClose}
    />
  );
}

/** Opens the comparison on the exact candidate the series is already matched to. */
function UpdateReview({
  item,
  onClose,
}: {
  item: MatchUpdate;
  onClose: () => void;
}) {
  const current = useQuery({
    queryKey: queryKeys.series(item.seriesId),
    queryFn: ({ signal }) => series(item.seriesId, { signal }),
  });
  const candidate = React.useMemo(
    () => ({
      providerId: item.providerId,
      providerSeriesId: item.providerSeriesId,
      title: item.candidateTitle,
      type: "MANGA",
      score: item.score ?? 1,
      ...(item.candidateCoverUrl ? { coverUrl: item.candidateCoverUrl } : {}),
    }),
    [item]
  );
  return (
    <IdentifyModal
      seriesId={item.seriesId}
      initialCandidate={candidate}
      current={currentKavita(current.data, item.name)}
      currentLoading={isIdentifyCurrentLoading({
        isPending: current.isPending,
        isFetching: current.isFetching,
        hasData: current.data !== undefined,
      })}
      currentError={current.isError ? current.error.message : null}
      onRetryCurrent={() => {
        void current.refetch();
      }}
      match={current.data?.match ?? null}
      currentCover={item.cover}
      onClose={onClose}
    />
  );
}

/**
 * The Task Home shows for one kind of background work: the one its own reply
 * named, followed through the Task list for live progress.
 */
function useLiveTask(
  types: readonly JobType[],
  known: Job | null | undefined
): Job | null {
  const select = React.useCallback(
    (jobs: Job[]) => liveTask(jobs, types, known),
    [types, known]
  );
  const { data } = useQuery({
    queryKey: queryKeys.jobs(),
    queryFn: fetchJobs,
    // The Settle tracker owns the initial fetch and polling.
    enabled: false,
    select,
  });
  return data !== undefined ? data : (known ?? null);
}

export function Home({ startupReady }: { startupReady: boolean }) {
  const qc = useQueryClient(),
    navigate = useNavigate();
  const {
    recs,
    recsLoading,
    recsFailed,
    recsError,
    refetchRecs,
    recsRefreshing,
    doRefreshRecs,
    visibleRecs,
    ownedKeys,
    dismissedGalleries,
    pendingKeys: recPendingKeys,
    feedbackItem,
    setFeedbackItem,
    feedbackQuery,
    updateFeedback,
    doDismissGallery,
    undoDismissGallery,
  } = useRecommendations("search");
  const { setup, pendingKeys, doStartDownload, duplicateDialog } =
    useGalleryDownload();
  const { inProgress: downloadsInProgress, failed: failedDownloads } =
    useDownloadSummary();
  const [selected, setSelected] = React.useState<DoujinSearchResult | null>(
    null
  );
  const [review, setReview] = React.useState<MatchSuggestion | null>(null);
  const [updateReview, setUpdateReview] = React.useState<MatchUpdate | null>(
    null
  );
  const [openedIds, setOpenedIds] = React.useState<ReadonlySet<number>>(
    new Set()
  );
  const [openedUpdateIds, setOpenedUpdateIds] = React.useState<
    ReadonlySet<number>
  >(new Set());
  const [recUndoHidden, setRecUndoHidden] = React.useState(false);
  const [retryingSeriesIds, setRetryingSeriesIds] = React.useState<
    ReadonlySet<number>
  >(new Set());
  const matchTriage = useMatchTriage();
  // A poll answered while a triage decision is on its way would show the item
  // again until the decision's own refetch; the lists wait for it instead.
  const triaging = useIsMutating({ mutationKey: TRIAGE_KEY }) > 0;
  const pollEvery = triaging ? false : HOME_POLL_MS;
  const updateTriage = useUpdateTriage();
  const findTriage = useFindTriage();

  const matches = useQuery({
    queryKey: queryKeys.homeMatches(),
    queryFn: homeMatches,
    refetchInterval: pollEvery,
  });
  const configured = !!matches.data?.configured;
  const kavitaMissing = matches.data?.configured === false;
  const feed = useQuery({
    queryKey: queryKeys.watchedGalleryFeed("home"),
    queryFn: ({ signal }) =>
      watchedGalleryFeed(
        {
          view: "inbox",
          offset: 0,
          limit: HOME_FEED_LIMIT,
          includeWatches: false,
        },
        { signal }
      ),
    refetchInterval: pollEvery,
  });
  const activity = useQuery({
    queryKey: queryKeys.homeActivity(),
    queryFn: homeActivity,
    enabled: startupReady,
    refetchInterval: 120_000,
  });
  const updates = useQuery({
    queryKey: queryKeys.homeUpdates(),
    queryFn: homeUpdates,
    refetchInterval: pollEvery,
  });
  const completed = useQuery({
    queryKey: queryKeys.downloadsCompleted(),
    queryFn: downloadsCompleted,
    enabled: startupReady,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const recommendationItems = React.useMemo(
    () => visibleRecs.slice(0, 6),
    [visibleRecs]
  );
  const discoveryItems = React.useMemo<DoujinSearchResult[]>(
    () =>
      (feed.data?.items ?? []).map((item) => ({
        ...item,
        coverUrl: item.coverUrl ?? undefined,
        tags: [],
      })),
    [feed.data]
  );
  const discoveryLabels = React.useMemo(
    () => (feed.data?.items ?? []).map((item) => item.watchLabel),
    [feed.data]
  );
  const visibleGalleries = React.useMemo(
    () => [...recommendationItems, ...discoveryItems],
    [recommendationItems, discoveryItems]
  );
  const reportsByKey = useLibraryMatchReports(visibleGalleries, {
    completed: completed.data,
    ttlMs: LIBRARY_MATCH_TTL_MS,
  });
  const owned = React.useMemo(
    () =>
      new Set([
        ...ownedKeys,
        ...(completed.data ?? []).map(
          (item) => `${item.source}:${item.galleryId}`
        ),
      ]),
    [ownedKeys, completed.data]
  );
  const { inLibrary, possible, better } = React.useMemo(() => {
    const inLib = new Set<string>();
    const poss = new Set<string>();
    const bett = new Set<string>();
    for (const [key, report] of reportsByKey) {
      if (
        report.matches.some(
          (match) =>
            match.confirmed &&
            ["In library", "Owned", "completed"].includes(match.status)
        )
      )
        inLib.add(key);
      const verdict = libraryMatchFor(report);
      if (verdict === "possible") poss.add(key);
      else if (verdict === "better") bett.add(key);
    }
    if (!kavitaMissing) {
      for (const item of feed.data?.items ?? []) {
        if (item.betterEditionOf) bett.add(`${item.source}:${item.galleryId}`);
      }
    }
    return { inLibrary: inLib, possible: poss, better: bett };
  }, [reportsByKey, feed.data, kavitaMissing]);
  const ownershipFor = React.useCallback(
    (key: string): GalleryOwnership["type"] =>
      inLibrary.has(key)
        ? "in-library"
        : owned.has(key)
          ? "downloaded"
          : possible.has(key)
            ? "possible-duplicate"
            : better.has(key)
              ? "better-edition"
              : "available",
    [inLibrary, owned, possible, better]
  );

  const scan = useLiveTask(SCAN_TYPES, matches.data?.scan);
  const scanning = isActive(scan);
  const scanFinishedMs = scan?.finishedAt
    ? new Date(toIsoUtc(scan.finishedAt)).getTime()
    : null;
  // An hourly clock is precise enough for a day-and-a-half threshold.
  const staleAt =
    scan?.status === "completed" && scanFinishedMs !== null
      ? scanFinishedMs + STALE_SCAN_MS
      : null;
  const now = useNowUntil(3_600_000, staleAt);
  const scanStale = staleAt !== null && now >= staleAt;
  const scanFailed = scan?.status === "failed";
  const scanPartial =
    scan?.status === "completed" && !!readField(scan.result, "failed");
  const scanState = React.useMemo<ScanState>(
    () => ({
      scan,
      scanning,
      failed: scanFailed,
      stale: scanStale,
      partial: scanPartial,
    }),
    [scan, scanning, scanFailed, scanStale, scanPartial]
  );
  const scanNow = useMutation({
    mutationFn: scanMatchable,
    onSuccess: async ({ id }) => {
      // The card shows the queued Task at once; its progress then comes from
      // the Task list, and the Settle tracker refreshes the suggestions when
      // the scan settles. A read already on its way would not know the Task.
      await qc.cancelQueries({ queryKey: queryKeys.homeMatches() });
      qc.setQueryData<HomeMatches>(
        queryKeys.homeMatches(),
        (data) =>
          data && { ...data, scan: queuedTask(id, "scan-matchable", data.scan) }
      );
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
    },
    onError: notifyError("Could not start matching scan"),
  });
  const cancelScan = useMutation({
    mutationFn: (jobId: number) => cancelJob(jobId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.homeMatches() });
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast({ tone: "info", title: "Matching scan cancelled" });
    },
    onError: notifyError("Could not cancel matching scan"),
  });
  const scanBusy = scanning || scanNow.isPending;
  const startScan = useStableCallback(() => scanNow.mutate());
  const stopScan = useStableCallback((jobId: number) =>
    cancelScan.mutate(jobId)
  );

  const refresh = useLiveTask(REFRESH_TYPES, updates.data?.refresh);
  const refreshing = isActive(refresh);
  const refreshNow = useMutation({
    mutationFn: refreshMatchedSeries,
    onSuccess: async ({ id }) => {
      // As for the scan: the card shows the refresh Task's own status.
      await qc.cancelQueries({ queryKey: queryKeys.homeUpdates() });
      qc.setQueryData<HomeUpdates>(
        queryKeys.homeUpdates(),
        (data) =>
          data && {
            ...data,
            refresh: queuedTask(id, "refresh-matched", data.refresh),
          }
      );
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
    },
    onError: notifyError("Could not check for provider updates"),
  });
  const startRefresh = useStableCallback(() => refreshNow.mutate());

  const matchItems = matches.data?.items ?? NONE;
  const updateItems = (configured && updates.data?.items) || NONE;
  const openReview = React.useCallback((item: MatchSuggestion) => {
    setOpenedIds((current) => new Set(current).add(item.seriesId));
    setReview(item);
  }, []);
  /** Opens the first candidate not yet opened this visit, so repeated presses work through the queue. */
  const reviewNext = useStableCallback(() => {
    const next =
      matchItems.find((item) => !openedIds.has(item.seriesId)) ?? matchItems[0];
    if (next) openReview(next);
  });
  const openUpdateReview = React.useCallback((item: MatchUpdate) => {
    setOpenedUpdateIds((current) => new Set(current).add(item.seriesId));
    setUpdateReview(item);
  }, []);
  const reviewNextUpdate = useStableCallback(() => {
    const next =
      updateItems.find((item) => !openedUpdateIds.has(item.seriesId)) ??
      updateItems[0];
    if (next) openUpdateReview(next);
  });
  // Closing without applying changes nothing on Home. What the dialog does
  // change refreshes itself: a queued sync once its Task settles, a protected
  // field or a removed match as soon as it is saved.
  const closeReview = React.useCallback(() => setReview(null), []);
  const closeUpdateReview = React.useCallback(() => setUpdateReview(null), []);

  const { decide: rejectMatches } = matchTriage;
  const reject = React.useCallback(
    (item: MatchSuggestion) => rejectMatches([item]),
    [rejectMatches]
  );
  const { decide: dismissUpdates } = updateTriage;
  const dismissUpdate = React.useCallback(
    (item: MatchUpdate) => dismissUpdates([item]),
    [dismissUpdates]
  );
  const dismissFinds = useStableCallback(
    (targets: readonly DoujinSearchResult[]) => {
      const keys = new Set(targets.map(findKey));
      findTriage.decide(
        (feed.data?.items ?? []).filter((item) => keys.has(findKey(item)))
      );
    }
  );
  const handleStartDownload = React.useCallback(
    (item: DoujinSearchResult) => {
      void doStartDownload(item);
    },
    [doStartDownload]
  );
  const handleDismissRecommendation = React.useCallback(
    async (item: DoujinSearchResult) => {
      setRecUndoHidden(false);
      await doDismissGallery(item);
    },
    [doDismissGallery]
  );
  const retryActivitySync = useStableCallback(
    async (seriesId: number, title: string) => {
      setRetryingSeriesIds((current) => new Set(current).add(seriesId));
      try {
        await enqueue("sync-series", { seriesIds: [seriesId] });
        // Only the Task list shows the queued sync; the Settle tracker
        // refreshes activity once it settles. Nothing here waits for either.
        void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
        toast({
          tone: "info",
          title: "Sync queued",
          description: `${title}: queued to retry metadata sync.`,
        });
      } catch (error) {
        notifyError("Could not retry sync")(error);
      } finally {
        setRetryingSeriesIds(
          (current) => new Set([...current].filter((id) => id !== seriesId))
        );
      }
    }
  );
  const retrySync = React.useCallback(
    (seriesId: number, title: string) => {
      void retryActivitySync(seriesId, title);
    },
    [retryActivitySync]
  );
  // Polled every minute by the sidebar's LowConfidenceBadge.
  const uncertain = useQuery({
    queryKey: queryKeys.lowConfidence(),
    queryFn: lowConfidenceCount,
    enabled: configured && startupReady,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
  });
  const uncertainCount = configured ? (uncertain.data?.count ?? 0) : 0;
  // The finds waiting in Discover's Better editions tab. Its key sits under
  // queryKeys.betterEditions(), so it is refreshed with the lists: when a
  // Better Edition Search settles, when a find is dismissed or restored, and
  // when a download completes. Following's own finds are a separate count.
  const betterEditions = useQuery({
    queryKey: queryKeys.betterEditions("count"),
    queryFn: betterEditionWaitingCount,
    enabled: startupReady,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const waitingBetterEditions = betterEditions.data?.count ?? 0;

  const retryMatches = useStableCallback(() => void matches.refetch());
  const retryFeed = useStableCallback(() => void feed.refetch());
  const retryActivity = useStableCallback(() => void activity.refetch());
  const retryRecs = useStableCallback(() => void refetchRecs());
  const refreshRecs = useStableCallback(() => void doRefreshRecs());
  const undoRecommendation = useStableCallback(
    (item: DoujinSearchResult) => void undoDismissGallery(item)
  );
  const hideRecUndo = React.useCallback(() => setRecUndoHidden(true), []);

  const hasActiveModal = Boolean(
    review || updateReview || selected || feedbackItem
  );
  // R works through both review queues; J, K and Enter belong to the matches section.
  const onKeyDown = React.useEffectEvent((event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || hasActiveModal)
      return;
    if (isEditableTarget(event.target) || event.key.toLowerCase() !== "r")
      return;
    if (matchItems.length > 0) {
      event.preventDefault();
      reviewNext();
    } else if (updateItems.length > 0) {
      event.preventDefault();
      reviewNextUpdate();
    }
  });
  React.useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const waiting: WaitingItem[] = [];
  if (failedDownloads > 0)
    waiting.push({
      key: "failed",
      to: "/downloader?tab=downloads&status=failed",
      icon: AlertTriangle,
      tone: "danger",
      label: `${failedDownloads} failed ${failedDownloads === 1 ? "download" : "downloads"}`,
    });
  if (uncertainCount > 0)
    waiting.push({
      key: "uncertain",
      to: "/libraries/review",
      icon: ShieldQuestion,
      tone: "warning",
      label: `${uncertainCount} uncertain ${uncertainCount === 1 ? "match" : "matches"} in Libraries`,
    });
  if (waitingBetterEditions > 0)
    waiting.push({
      key: "better-editions",
      to: BETTER_EDITIONS_TAB,
      icon: Sparkles,
      label: `${waitingBetterEditions} better ${waitingBetterEditions === 1 ? "edition" : "editions"} waiting`,
    });
  if (downloadsInProgress > 0)
    waiting.push({
      key: "downloading",
      to: "/downloader?tab=downloads",
      icon: Loader2,
      mobileOnly: true,
      spin: true,
      label: `${downloadsInProgress} downloading`,
    });
  const caughtUp =
    configured &&
    !feed.isPending &&
    !feed.isError &&
    !uncertain.isPending &&
    !matchItems.length &&
    !discoveryItems.length &&
    !updates.isPending &&
    !updateItems.length &&
    uncertainCount === 0 &&
    !scanning &&
    !scanFailed &&
    !scanStale &&
    !scanPartial;
  // Work comes first; recommendations lead only once nothing is waiting.
  const recsFirst = caughtUp && waiting.every((item) => item.mobileOnly);
  const chipClass =
    "inline-flex min-h-9 items-center gap-1.5 rounded-full border bg-surface px-3 text-sm font-medium transition-colors hover:bg-surface-2 max-lg:min-h-11 pointer-coarse:min-h-11";
  // Without Kavita only downloads are listed, so no sync can have failed.
  const failedActivityCount = kavitaMissing
    ? 0
    : (activity.data ?? []).filter((item) => item.action === "failed").length;

  const recommendations = (
    <RecommendationsSection
      popular={recs?.mode === "popular"}
      items={recommendationItems}
      loading={recsLoading}
      empty={!recs}
      failed={recsFailed}
      errorMessage={recsError?.message}
      onRetry={retryRecs}
      refreshing={recsRefreshing}
      onRefresh={refreshRecs}
      first={recsFirst}
      dismissed={dismissedGalleries}
      undoHidden={recUndoHidden}
      onUndo={undoRecommendation}
      onHideUndo={hideRecUndo}
      feedbackPendingKeys={recPendingKeys}
      onFeedback={setFeedbackItem}
      ownershipFor={ownershipFor}
      pendingKeys={pendingKeys}
      setupStatus={setup.status}
      onOpen={setSelected}
      onDownload={handleStartDownload}
    />
  );

  const caughtUpCard = (
    <section
      aria-labelledby="home-caught-up"
      className="min-w-0 rounded-xl border border-border bg-surface p-4 sm:p-5"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-success/10 text-success">
            <CheckCircle2 aria-hidden="true" className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h2
              id="home-caught-up"
              tabIndex={-1}
              className="rounded-md text-base font-semibold tracking-tight"
            >
              You’re all caught up
            </h2>
            <p className="mt-0.5 text-pretty text-sm text-muted">
              No matches, provider updates, or Following finds waiting.
              {scan?.finishedAt ? ` Checked ${timeAgo(scan.finishedAt)}.` : ""}
            </p>
            {failedActivityCount > 0 && (
              <p className="mt-1 flex items-center gap-1.5 text-xs font-medium text-danger">
                <AlertTriangle
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                />
                {failedActivityCount} recent sync{" "}
                {failedActivityCount === 1 ? "error" : "errors"} to review
                below.
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ScanButton
            busy={scanBusy}
            scanning={scanning}
            disabled={!configured}
            onScan={startScan}
          />
          <Button
            variant="outline"
            size="sm"
            disabled={refreshing || refreshNow.isPending}
            onClick={startRefresh}
          >
            {refreshing || refreshNow.isPending ? (
              <Spinner />
            ) : (
              <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            Check updates
          </Button>
          <SectionLink to="/downloader?tab=watched">Open Following</SectionLink>
        </div>
      </div>
      <TriageUndoBar triage={matchTriage} label={rejectedSummary} />
      <TriageUndoBar triage={updateTriage} label={dismissedUpdateSummary} />
      <TriageUndoBar triage={findTriage} label={dismissedFindsSummary} />
    </section>
  );

  const queues = (
    <div className="grid min-w-0 items-start gap-6 lg:grid-cols-2">
      {kavitaMissing ? (
        <section
          aria-labelledby="home-kavita-setup"
          className="flex min-w-0 flex-col items-start self-start rounded-xl border border-primary/40 bg-surface p-4 sm:p-5"
        >
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Link2 aria-hidden="true" className="h-5 w-5" />
          </span>
          <h2
            id="home-kavita-setup"
            tabIndex={-1}
            className="mt-4 rounded-md text-base font-semibold tracking-tight"
          >
            Connect your Kavita library
          </h2>
          <p className="mt-1 max-w-prose text-pretty text-sm text-muted">
            H-Tosho checks your series against metadata providers and suggests
            better titles, descriptions, tags, and covers. You review every
            change before it syncs to Kavita.
          </p>
          <p className="mt-3 max-w-prose text-pretty text-sm text-muted">
            You’ll need your Kavita server address and an admin Auth Key from
            Kavita’s User Settings.
          </p>
          <Button asChild className="mt-5">
            <PrefetchLink to="/settings?tab=kavita#kavita-connection">
              Connect Kavita
              <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
            </PrefetchLink>
          </Button>
        </section>
      ) : (
        <MatchesSection
          configured={configured}
          items={matchItems}
          loading={matches.isPending}
          error={matches.isError ? matches.error : null}
          onRetry={retryMatches}
          scan={scanState}
          scanBusy={scanBusy}
          onScan={startScan}
          cancelling={cancelScan.isPending}
          onCancelScan={stopScan}
          openedIds={openedIds}
          onOpen={openReview}
          onReviewNext={reviewNext}
          onReject={reject}
          rejected={matchTriage}
          uncertainCount={uncertainCount}
          keyboard={!hasActiveModal}
        />
      )}

      <div className="flex min-w-0 flex-col gap-6">
        <FollowingSection
          items={discoveryItems}
          labels={discoveryLabels}
          inboxCount={feed.data?.inboxCount}
          loading={feed.isPending}
          error={feed.isError ? feed.error : null}
          onRetry={retryFeed}
          ownershipFor={ownershipFor}
          pendingKeys={pendingKeys}
          setupStatus={setup.status}
          onOpen={setSelected}
          onDownload={handleStartDownload}
          onDismiss={dismissFinds}
          dismissed={findTriage}
        />
        <UpdatesSection
          items={updateItems}
          refresh={refresh}
          refreshing={refreshing}
          requesting={refreshNow.isPending}
          onRefresh={startRefresh}
          openedIds={openedUpdateIds}
          onOpen={openUpdateReview}
          onReviewNext={reviewNextUpdate}
          onDismiss={dismissUpdate}
          dismissed={updateTriage}
        />
      </div>
    </div>
  );

  const hasVisibleWaiting = waiting.length > 0;
  const mobileOnlyWaiting =
    hasVisibleWaiting && waiting.every((item) => item.mobileOnly);

  return (
    <div className="flex min-w-0 flex-col gap-6 sm:gap-8">
      <div className="flex min-w-0 flex-col gap-3 sm:gap-4">
        <PageHeader icon={<House className="h-5 w-5" />} title="Home" />
        {hasVisibleWaiting && (
          <nav
            aria-label="Waiting for you"
            className={mobileOnlyWaiting ? "lg:hidden" : undefined}
          >
            <ul className="flex flex-wrap gap-2">
              {waiting.map((item) => {
                const Icon = item.icon;
                const className = cn(
                  chipClass,
                  "gap-2 pl-2.5",
                  item.tone === "danger"
                    ? "border-danger/40 bg-danger/10 text-danger hover:bg-danger/15"
                    : item.tone === "warning"
                      ? "border-warning/40 bg-warning/10 text-foreground hover:bg-warning/15"
                      : "border-border-2"
                );
                return (
                  <li
                    key={item.key}
                    className={item.mobileOnly ? "lg:hidden" : undefined}
                  >
                    <PrefetchLink to={item.to} className={className}>
                      <Icon
                        aria-hidden="true"
                        className={cn(
                          "h-4 w-4 shrink-0",
                          item.spin && "animate-spin",
                          item.tone === "warning"
                            ? "text-warning"
                            : item.tone === "danger"
                              ? ""
                              : "text-primary"
                        )}
                      />
                      {item.label}
                      <ArrowRight
                        aria-hidden="true"
                        className="h-3.5 w-3.5 text-muted"
                      />
                    </PrefetchLink>
                  </li>
                );
              })}
            </ul>
          </nav>
        )}
      </div>

      {recsFirst ? (
        <>
          {recommendations}
          {caughtUpCard}
        </>
      ) : (
        <>
          {caughtUp ? caughtUpCard : queues}
          {recommendations}
        </>
      )}

      <ActivitySection
        items={activity.data}
        loading={activity.isPending}
        error={activity.isError ? activity.error : null}
        onRetry={retryActivity}
        kavitaMissing={kavitaMissing}
        retryingSeriesIds={retryingSeriesIds}
        onRetrySync={retrySync}
      />
      <React.Suspense fallback={null}>
        {feedbackItem && (
          <GalleryFeedbackDialog
            item={feedbackItem}
            feedback={feedbackQuery.data}
            pending={
              recPendingKeys.has(
                `${feedbackItem.source}:${feedbackItem.galleryId}`
              ) ||
              recsRefreshing ||
              recsLoading
            }
            onClose={() => setFeedbackItem(null)}
            onAction={(request) => void updateFeedback(request)}
            onDismiss={() => void handleDismissRecommendation(feedbackItem)}
          />
        )}
        {review && (
          <CandidateReview
            key={review.seriesId}
            item={review}
            onClose={closeReview}
          />
        )}
        {updateReview && (
          <UpdateReview
            key={updateReview.seriesId}
            item={updateReview}
            onClose={closeUpdateReview}
          />
        )}
        {selected && (
          <GalleryDetailModal
            item={selected}
            onClose={() => setSelected(null)}
            onDownload={() => void doStartDownload(selected)}
            checking={pendingKeys.has(
              `${selected.source}:${selected.galleryId}`
            )}
            downloaded={
              owned.has(`${selected.source}:${selected.galleryId}`) ||
              inLibrary.has(`${selected.source}:${selected.galleryId}`)
            }
            inLibrary={inLibrary.has(
              `${selected.source}:${selected.galleryId}`
            )}
            libraryMatch={reportsByKey
              .get(`${selected.source}:${selected.galleryId}`)
              ?.matches.find(
                (match) => match.confirmed && match.status === "In library"
              )}
            setup={setup}
            onSearchTag={(fragment, source) => {
              void navigate(
                `/downloader?tab=search&source=${source ?? selected.source}&q=${encodeURIComponent(fragment)}`
              );
            }}
          />
        )}
      </React.Suspense>
      {duplicateDialog}
    </div>
  );
}
