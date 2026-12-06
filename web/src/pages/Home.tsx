import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { prefetchRoute } from "../lib/routeChunks";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  Eraser,
  History,
  House,
  Image as ImageIcon,
  Inbox,
  Link2,
  Loader2,
  PenLine,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldQuestion,
  Sparkles,
  Unlink,
  X,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { PhaseIcon } from "../lib/downloadPhase";
import {
  api,
  type DoujinSearchResult,
  type MatchSuggestion,
  type MatchUpdate,
} from "../lib/api";
import { cn, errorMessage, timeAgo, toIsoUtc } from "../lib/utils";
import { toast } from "../lib/toast";
import { useNowUntil } from "../lib/useNow";
import { useStableCallback } from "../lib/useStableCallback";
import {
  useDownloadSummary,
  useGalleryDownloadPhase,
} from "../lib/DownloadsContext";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  PageHeader,
  Pager,
  ProgressBar,
  ProviderBadge,
  Skeleton,
  Spinner,
} from "../components/ui";
import {
  Cover,
  GalleryCard,
  OwnershipChip,
  PRIORITY_COVERS,
  SourceBadge,
} from "./downloader/GalleryCard";
import type { DownloadSetup } from "./downloader/state";
import {
  galleryActionLabel,
  libraryMatchFor,
  type GalleryOwnership,
} from "./downloader/ownership";
import { QUERY_STALE_TIME, queryKeys } from "../lib/queryKeys";
import { BETTER_EDITIONS_TAB } from "../lib/betterEditions";
import { currentKavita } from "../lib/identifyCurrent";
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
  activitySeriesId,
  formatFollowingMeta,
  friendlyActivityError,
  isEditableTarget,
} from "./home/helpers";
import { readField } from "../../../server/src/contracts/guards";

type ActivityTone = "success" | "danger" | "muted";
const activityMeta: Record<
  string,
  { label: string; icon: LucideIcon; tone: ActivityTone }
> = {
  downloaded: { label: "Downloaded", icon: Download, tone: "success" },
  matched: { label: "Matched", icon: Link2, tone: "success" },
  updated: { label: "Metadata updated", icon: PenLine, tone: "success" },
  failed: { label: "Sync failed", icon: XCircle, tone: "danger" },
  unmatched: { label: "Match removed", icon: Unlink, tone: "muted" },
  cover: { label: "Cover updated", icon: ImageIcon, tone: "success" },
  cleared: { label: "Metadata cleared", icon: Eraser, tone: "muted" },
};
const activityToneClass: Record<ActivityTone, string> = {
  success: "bg-success/10 text-success",
  danger: "bg-danger/10 text-danger",
  muted: "bg-surface-2 text-muted",
};

/** A scan older than this has missed its daily run. */
const STALE_SCAN_MS = 36 * 3_600_000;

/** Confidence bands: only the extremes get a colour; the label and number always carry the meaning. */
function matchBand(score: number): {
  label: string;
  tone: "success" | "default" | "warning";
} {
  return score >= 0.95
    ? { label: "Strong", tone: "success" }
    : score >= 0.85
      ? { label: "Likely", tone: "default" }
      : { label: "Unsure", tone: "warning" };
}

function SectionHeading({
  id,
  title,
  count,
  countLabel,
  description,
  inline,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  countLabel?: string;
  description?: string;
  inline?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div
        className={cn(
          "min-w-0",
          inline && "flex flex-wrap items-baseline gap-x-3 gap-y-0.5"
        )}
      >
        <h2
          id={id}
          tabIndex={-1}
          className="flex scroll-mt-16 items-center gap-2 rounded-md text-base font-semibold tracking-tight"
        >
          <span>
            {title}
            {count !== undefined && (
              <span className="sr-only">
                {" "}
                {count} {countLabel ?? "items"}
              </span>
            )}
          </span>
          {count !== undefined && (
            <Badge tone="muted" className="tabular-nums" aria-hidden="true">
              {count}
            </Badge>
          )}
        </h2>
        {description && (
          <p
            className={cn("text-pretty text-sm text-muted", !inline && "mt-1")}
          >
            {description}
          </p>
        )}
      </div>
      {children}
    </div>
  );
}

function PrefetchLink({
  to,
  onPointerEnter,
  onFocus,
  ...props
}: React.ComponentProps<typeof Link>) {
  const qc = useQueryClient();
  const warm = () =>
    prefetchRoute(typeof to === "string" ? to : (to.pathname ?? "/"), qc);
  return (
    <Link
      to={to}
      onPointerEnter={(event) => {
        warm();
        onPointerEnter?.(event);
      }}
      onFocus={(event) => {
        warm();
        onFocus?.(event);
      }}
      {...props}
    />
  );
}

function SectionLink({
  to,
  children,
}: {
  to: string;
  children: React.ReactNode;
}) {
  return (
    <PrefetchLink
      to={to}
      className="inline-flex min-h-9 items-center gap-1.5 rounded-md text-sm font-medium text-primary underline-offset-4 hover:underline max-lg:min-h-11 pointer-coarse:min-h-11"
    >
      {children}
      <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
    </PrefetchLink>
  );
}

type WaitingItem = {
  key: string;
  label: string;
  icon: LucideIcon;
  tone?: "warning" | "danger";
  to: string;
  mobileOnly?: boolean;
  spin?: boolean;
};

/** Persistent in-section recovery strip so Undo survives past the 12s toast. */
function SessionUndoBar({
  summary,
  pending,
  onUndo,
  onUndoAll,
  onDismiss,
}: {
  summary: string;
  pending: boolean;
  onUndo: () => void;
  onUndoAll?: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-2/60 px-3 py-2 text-xs"
    >
      <span className="min-w-0 text-pretty text-muted">{summary}</span>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="outline" disabled={pending} onClick={onUndo}>
          {pending ? (
            <Spinner className="h-3.5 w-3.5" />
          ) : (
            <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          Undo
        </Button>
        {onUndoAll && (
          <Button
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={onUndoAll}
          >
            Restore all
          </Button>
        )}
        <Button
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          disabled={pending}
          onClick={onDismiss}
          aria-label="Hide undo notice"
        >
          <X aria-hidden="true" className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

/** A cover with a caption, so the current → proposed direction never relies on the arrow alone. */
function CoverWithLabel({
  url,
  title,
  label,
  priority = false,
}: {
  url: string | undefined;
  title: string;
  label: string;
  priority?: boolean;
}) {
  return (
    <span className="flex w-16 flex-col items-center gap-1 sm:w-24">
      <Cover
        url={url}
        title={title}
        priority={priority}
        className="h-24 w-16 rounded-md sm:h-36 sm:w-24"
      />
      <span className="text-xs leading-none text-muted">{label}</span>
    </span>
  );
}

/** Keeps the proposed-cover slot fixed when a provider candidate has no artwork. */
function MissingProposedCover() {
  return (
    <span className="flex w-16 flex-col items-center gap-1 sm:w-24">
      <span
        aria-hidden="true"
        className="flex h-24 w-16 items-center justify-center rounded-md border border-dashed border-border-2 bg-surface-2/60 px-1.5 text-center text-xs text-muted sm:h-36 sm:w-24"
      >
        No cover
      </span>
      <span className="text-xs leading-none text-muted">Proposed</span>
    </span>
  );
}

function LoadingRows() {
  return (
    <div
      aria-label="Loading galleries"
      role="status"
      className="space-y-4 py-4"
    >
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex gap-3">
          <Skeleton className="h-24 w-16 shrink-0 rounded-md sm:h-36 sm:w-24" />
          <div className="flex-1 space-y-2 pt-1">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}

function CandidateReview({
  item,
  onClose,
}: {
  item: MatchSuggestion;
  onClose: () => void;
}) {
  const current = useQuery({
    queryKey: queryKeys.series(item.seriesId),
    queryFn: ({ signal }) => api.series(item.seriesId, { signal }),
  });
  return (
    <IdentifyModal
      seriesId={item.seriesId}
      initialCandidate={item.candidate}
      current={currentKavita(current.data, item.name)}
      currentLoading={current.isPending}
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
    queryFn: ({ signal }) => api.series(item.seriesId, { signal }),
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
      currentLoading={current.isPending}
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

interface FollowingRowProps {
  item: DoujinSearchResult;
  label?: string;
  ownership: GalleryOwnership;
  starting: boolean;
  reviewing: boolean;
  setupStatus: DownloadSetup["status"];
  priority?: boolean;
  onOpen: (item: DoujinSearchResult) => void;
  onDownload: (item: DoujinSearchResult) => void;
  onDismiss: (item: DoujinSearchResult) => void;
}

/** One Following find: the same download, ownership and dismiss decisions as a Discover card, in a list row. */
const FollowingRow = React.memo(
  function FollowingRow({
    item,
    label,
    ownership,
    starting,
    reviewing,
    setupStatus,
    priority = false,
    onOpen,
    onDownload,
    onDismiss,
  }: FollowingRowProps) {
    // The Download Phase only, so the row never re-renders on byte/speed ticks.
    const taskPhase = useGalleryDownloadPhase(item.source, item.galleryId);
    const underway = starting || !!taskPhase;
    const inLibrary = ownership.type === "in-library",
      owned = inLibrary || ownership.type === "downloaded",
      possible = ownership.type === "possible-duplicate";
    const actionLabel = galleryActionLabel({
      phase: taskPhase,
      starting,
      inLibrary,
      owned,
      possibleDuplicate: possible,
      needsFolder: setupStatus === "missing",
    });
    const metaText = formatFollowingMeta({
      artists: item.artists,
      pageCount: item.pageCount,
      label,
    });
    return (
      <li className="min-w-0 py-4">
        <div className="relative flex min-w-0 items-start gap-3">
          <div
            aria-hidden="true"
            className="h-20 w-14 shrink-0 overflow-hidden rounded-md"
          >
            <Cover
              url={item.coverUrl}
              title={item.title}
              priority={priority}
              className="h-full w-full"
            />
          </div>
          <div className="min-w-0 flex-1">
            <h3>
              <button
                type="button"
                onClick={() => onOpen(item)}
                className="ui-title-trigger break-words text-left text-sm font-medium underline-offset-4 hover:text-primary hover:underline"
              >
                {item.title}
              </button>
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
              <SourceBadge source={item.source} />
              {metaText && <span className="text-pretty">{metaText}</span>}
            </div>
            {ownership.type !== "available" && (
              <div className="mt-2">
                <OwnershipChip
                  type={ownership.type}
                  showHelp={
                    ownership.type === "better-edition" ||
                    ownership.type === "possible-duplicate"
                  }
                />
              </div>
            )}
            <div className="relative z-10 mt-2.5 flex flex-wrap items-center gap-2">
              {/* Owned finds already carry their ownership chip; a faded disabled button would only repeat it. */}
              {(!owned || underway) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    underway ||
                    setupStatus === "loading" ||
                    setupStatus === "error"
                  }
                  onClick={() => onDownload(item)}
                  aria-label={`${actionLabel}: ${item.title}`}
                >
                  {taskPhase ? (
                    <PhaseIcon
                      phase={taskPhase}
                      toned={false}
                      className="h-3.5 w-3.5"
                    />
                  ) : underway ? (
                    <Spinner />
                  ) : (
                    <Download aria-hidden="true" className="h-3.5 w-3.5" />
                  )}
                  {actionLabel}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={reviewing}
                onClick={() => onDismiss(item)}
                aria-label={`Dismiss ${item.title}`}
              >
                {reviewing ? (
                  <Spinner />
                ) : (
                  <X aria-hidden="true" className="h-3.5 w-3.5" />
                )}
                Dismiss
              </Button>
            </div>
          </div>
        </div>
      </li>
    );
  },
  (prev, next) =>
    prev.item === next.item &&
    prev.label === next.label &&
    prev.ownership.type === next.ownership.type &&
    prev.starting === next.starting &&
    prev.reviewing === next.reviewing &&
    prev.setupStatus === next.setupStatus &&
    prev.priority === next.priority &&
    prev.onOpen === next.onOpen &&
    prev.onDownload === next.onDownload &&
    prev.onDismiss === next.onDismiss
);

const notifyError = (title: string) => (error: unknown) =>
  toast({ tone: "danger", title, description: errorMessage(error) });

export function Home() {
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
    feedbackPending,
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
  const [dismissingUpdates, setDismissingUpdates] = React.useState(
    new Set<number>()
  );
  const [openedIds, setOpenedIds] = React.useState(new Set<number>());
  const [openedUpdateIds, setOpenedUpdateIds] = React.useState(
    new Set<number>()
  );
  const [matchPage, setMatchPage] = React.useState(1);
  const [focusedSeriesId, setFocusedSeriesId] = React.useState<number | null>(
    null
  );
  const matchRowRefs = React.useRef<Map<number, HTMLLIElement>>(new Map());
  const [reviewingKeys, setReviewingKeys] = React.useState(new Set<string>());
  const [rejectedIds, setRejectedIds] = React.useState(new Set<number>());
  const [recentlyRejected, setRecentlyRejected] = React.useState<
    MatchSuggestion[]
  >([]);
  const [restoringMatches, setRestoringMatches] = React.useState(false);
  const [recentlyDismissedUpdates, setRecentlyDismissedUpdates] =
    React.useState<MatchUpdate[]>([]);
  const [restoringUpdates, setRestoringUpdates] = React.useState(false);
  const [recentlyDismissedFinds, setRecentlyDismissedFinds] = React.useState<
    DoujinSearchResult[]
  >([]);
  const [restoringFinds, setRestoringFinds] = React.useState(false);
  const [recUndoHidden, setRecUndoHidden] = React.useState(false);
  const [retryingSeriesIds, setRetryingSeriesIds] = React.useState(
    new Set<number>()
  );
  const matches = useQuery({
    queryKey: queryKeys.homeMatches(),
    queryFn: api.homeMatches,
    refetchInterval: (query) =>
      ["queued", "running"].includes(query.state.data?.scan?.status ?? "")
        ? 3000
        : 60_000,
  });
  const kavitaMissing = matches.data?.configured === false;
  const feed = useQuery({
    queryKey: queryKeys.watchedGalleryFeed("home"),
    queryFn: ({ signal }) =>
      api.watchedGalleryFeed(
        { view: "inbox", offset: 0, limit: 4 },
        { signal }
      ),
    refetchInterval: 60_000,
  });
  const activity = useQuery({
    queryKey: queryKeys.homeActivity(),
    queryFn: api.homeActivity,
    refetchInterval: 120_000,
  });
  const updates = useQuery({
    queryKey: queryKeys.homeUpdates(),
    queryFn: api.homeUpdates,
    refetchInterval: (query) =>
      ["queued", "running"].includes(query.state.data?.refresh?.status ?? "")
        ? 3000
        : 60_000,
  });
  const completed = useQuery({
    queryKey: queryKeys.downloadsCompleted(),
    queryFn: api.downloadsCompleted,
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
  const visibleGalleries = React.useMemo(
    () => [...recommendationItems, ...discoveryItems],
    [recommendationItems, discoveryItems]
  );
  const completedResetKey = React.useMemo(() => {
    if (!completed.data) return null;
    let latest = "";
    for (const item of completed.data)
      if ((item.finishedAt ?? "") > latest) latest = item.finishedAt ?? "";
    return `${completed.data.length}:${latest}`;
  }, [completed.data]);
  const reportsByKey = useLibraryMatchReports(visibleGalleries, {
    resetKey: completedResetKey,
    ttlMs: 30_000,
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
  const ownershipFor = (key: string): GalleryOwnership => ({
    type: inLibrary.has(key)
      ? "in-library"
      : owned.has(key)
        ? "downloaded"
        : possible.has(key)
          ? "possible-duplicate"
          : better.has(key)
            ? "better-edition"
            : "available",
  });
  const scan = matches.data?.scan;
  const scanning = ["queued", "running"].includes(scan?.status ?? "");
  const matchItems = React.useMemo(
    () => matches.data?.items ?? [],
    [matches.data?.items]
  );
  const matchPageCount = Math.max(1, Math.ceil(matchItems.length / 4));
  const currentMatchPage = Math.min(matchPage, matchPageCount);
  const visibleMatchItems = React.useMemo(
    () => matchItems.slice((currentMatchPage - 1) * 4, currentMatchPage * 4),
    [matchItems, currentMatchPage]
  );
  const focusedMatchIndex = React.useMemo(() => {
    if (focusedSeriesId === null) return -1;
    return visibleMatchItems.findIndex(
      (item) => item.seriesId === focusedSeriesId
    );
  }, [visibleMatchItems, focusedSeriesId]);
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
  const scanNow = useMutation({
    mutationFn: api.scanMatchable,
    onSuccess: () => {
      // The card reads the scan Task's own status from its reply, and polls
      // quickly only once it sees the Task queued. The Settle tracker
      // refreshes the suggestions when the scan settles.
      void qc.invalidateQueries({ queryKey: queryKeys.homeMatches() });
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
    },
    onError: notifyError("Could not start matching scan"),
  });
  const cancelScan = useMutation({
    mutationFn: (jobId: number) => api.cancelJob(jobId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.homeMatches() });
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast({ tone: "info", title: "Matching scan cancelled" });
    },
    onError: notifyError("Could not cancel matching scan"),
  });
  const scanBusy = scanning || scanNow.isPending;
  const openReview = React.useCallback((item: MatchSuggestion) => {
    setOpenedIds((current) => new Set(current).add(item.seriesId));
    setReview(item);
  }, []);
  /** Opens the first candidate not yet opened this visit, so repeated presses work through the queue. */
  const reviewNext = React.useCallback(() => {
    const next =
      matchItems.find((item) => !openedIds.has(item.seriesId)) ?? matchItems[0];
    if (next) openReview(next);
  }, [matchItems, openedIds, openReview]);
  const openUpdateReview = React.useCallback((item: MatchUpdate) => {
    setOpenedUpdateIds((current) => new Set(current).add(item.seriesId));
    setUpdateReview(item);
  }, []);
  async function restoreRejectedMatches(targets: MatchSuggestion[]) {
    if (!targets.length) return;
    setRestoringMatches(true);
    try {
      await Promise.all(
        targets.map((target) => api.restoreMatchCandidate(target))
      );
      const restoredIds = new Set(targets.map((target) => target.seriesId));
      setRecentlyRejected((current) =>
        current.filter((entry) => !restoredIds.has(entry.seriesId))
      );
      await qc.invalidateQueries({ queryKey: queryKeys.homeMatches() });
    } catch (error) {
      notifyError("Could not undo")(error);
    } finally {
      setRestoringMatches(false);
    }
  }
  async function reject(item: MatchSuggestion) {
    setRejectedIds((current) => new Set(current).add(item.seriesId));
    try {
      await api.rejectMatchCandidate(item);
      setRecentlyRejected((current) => [
        ...current.filter((entry) => entry.seriesId !== item.seriesId),
        item,
      ]);
      await qc.invalidateQueries({ queryKey: queryKeys.homeMatches() });
      toast({
        tone: "info",
        title: "Marked as not a match",
        description: `${item.name}: this candidate stays hidden. Different candidates can still appear.`,
        action: {
          label: "Undo",
          onClick: () => {
            void restoreRejectedMatches([item]);
          },
        },
      });
    } catch (error) {
      notifyError("Could not save your decision")(error);
    } finally {
      setRejectedIds(
        (current) => new Set([...current].filter((id) => id !== item.seriesId))
      );
    }
  }
  async function restoreDismissedUpdates(targets: MatchUpdate[]) {
    if (!targets.length) return;
    setRestoringUpdates(true);
    try {
      await Promise.all(
        targets.map((target) => api.dismissMatchUpdate(target.seriesId, false))
      );
      const restoredIds = new Set(targets.map((target) => target.seriesId));
      setRecentlyDismissedUpdates((current) =>
        current.filter((entry) => !restoredIds.has(entry.seriesId))
      );
      await qc.invalidateQueries({ queryKey: queryKeys.homeUpdates() });
    } catch (error) {
      notifyError("Could not undo")(error);
    } finally {
      setRestoringUpdates(false);
    }
  }
  async function dismissUpdate(item: MatchUpdate) {
    setDismissingUpdates((current) => new Set(current).add(item.seriesId));
    try {
      await api.dismissMatchUpdate(item.seriesId, true);
      setRecentlyDismissedUpdates((current) => [
        ...current.filter((entry) => entry.seriesId !== item.seriesId),
        item,
      ]);
      await qc.invalidateQueries({ queryKey: queryKeys.homeUpdates() });
      toast({
        tone: "info",
        title: "Update dismissed",
        description: `${item.name}: this provider change stays hidden. A later change will show up again.`,
        action: {
          label: "Undo",
          onClick: () => {
            void restoreDismissedUpdates([item]);
          },
        },
      });
    } catch (error) {
      notifyError("Could not dismiss the update")(error);
    } finally {
      setDismissingUpdates(
        (current) => new Set([...current].filter((id) => id !== item.seriesId))
      );
    }
  }
  async function restoreDismissedFinds(targets: DoujinSearchResult[]) {
    if (!targets.length) return;
    const refs = targets.map((item) => ({
      source: item.source,
      galleryId: item.galleryId,
    }));
    const keys = new Set(refs.map((ref) => `${ref.source}:${ref.galleryId}`));
    setRestoringFinds(true);
    try {
      await api.reviewWatchedGalleries(refs, false);
      setRecentlyDismissedFinds((current) =>
        current.filter(
          (entry) => !keys.has(`${entry.source}:${entry.galleryId}`)
        )
      );
      await qc.invalidateQueries({ queryKey: queryKeys.watchedGalleryFeed() });
    } catch (error) {
      notifyError("Could not undo")(error);
    } finally {
      setRestoringFinds(false);
    }
  }
  async function dismissFinds(targets: DoujinSearchResult[]) {
    const keys = targets.map((item) => `${item.source}:${item.galleryId}`),
      refs = targets.map((item) => ({
        source: item.source,
        galleryId: item.galleryId,
      }));
    setReviewingKeys((current) => new Set([...current, ...keys]));
    try {
      await api.reviewWatchedGalleries(refs, true);
      setRecentlyDismissedFinds((current) => [
        ...current.filter(
          (entry) => !keys.includes(`${entry.source}:${entry.galleryId}`)
        ),
        ...targets,
      ]);
      await qc.invalidateQueries({ queryKey: queryKeys.watchedGalleryFeed() });
      toast({
        tone: "info",
        title:
          targets.length === 1
            ? "Dismissed"
            : `${targets.length} finds dismissed`,
        description:
          targets.length === 1
            ? targets[0].title
            : "They left the Following inbox and stay in All finds.",
        action: {
          label: "Undo",
          onClick: () => {
            void restoreDismissedFinds(targets);
          },
        },
      });
    } catch (error) {
      notifyError("Could not dismiss")(error);
    } finally {
      setReviewingKeys(
        (current) =>
          new Set([...current].filter((value) => !keys.includes(value)))
      );
    }
  }
  const dismissSingle = useStableCallback((target: DoujinSearchResult) => {
    void dismissFinds([target]);
  });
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
  async function retryActivitySync(seriesId: number, title: string) {
    setRetryingSeriesIds((current) => new Set(current).add(seriesId));
    try {
      await api.enqueue("sync-series", { seriesIds: [seriesId] });
      await qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      await qc.invalidateQueries({ queryKey: queryKeys.homeActivity() });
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
  const inboxCount = feed.data?.inboxCount ?? discoveryItems.length;
  // Polled every minute by the sidebar's LowConfidenceBadge.
  const uncertain = useQuery({
    queryKey: queryKeys.lowConfidence(),
    queryFn: api.lowConfidenceCount,
    enabled: !!matches.data?.configured,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
  });
  const uncertainCount = matches.data?.configured
    ? (uncertain.data?.count ?? 0)
    : 0;
  // The finds waiting in Discover's Better editions tab. Its key sits under
  // queryKeys.betterEditions(), so it is refreshed with the lists: when a
  // Better Edition Search settles, when a find is dismissed or restored, and
  // when a download completes. Following's own finds are a separate count.
  const betterEditions = useQuery({
    queryKey: queryKeys.betterEditions("count"),
    queryFn: api.betterEditionWaitingCount,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const waitingBetterEditions = betterEditions.data?.count ?? 0;
  const updateItems = React.useMemo(
    () => (matches.data?.configured ? (updates.data?.items ?? []) : []),
    [matches.data?.configured, updates.data?.items]
  );
  const reviewNextUpdate = React.useCallback(() => {
    const next =
      updateItems.find((item) => !openedUpdateIds.has(item.seriesId)) ??
      updateItems[0];
    if (next) openUpdateReview(next);
  }, [updateItems, openedUpdateIds, openUpdateReview]);
  const moveMatchFocus = React.useCallback(
    (delta: 1 | -1) => {
      if (!visibleMatchItems.length) return;
      const next =
        focusedMatchIndex < 0
          ? delta > 0
            ? 0
            : visibleMatchItems.length - 1
          : (focusedMatchIndex + delta + visibleMatchItems.length) %
            visibleMatchItems.length;
      setFocusedSeriesId(visibleMatchItems[next].seriesId);
      matchRowRefs.current.get(next)?.scrollIntoView({ block: "nearest" });
    },
    [visibleMatchItems, focusedMatchIndex]
  );
  const hasActiveModal = Boolean(
    review || updateReview || selected || feedbackItem
  );
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || hasActiveModal)
        return;
      if (isEditableTarget(event.target)) return;
      const key = event.key.toLowerCase();
      if (key === "r" && (matchItems.length > 0 || updateItems.length > 0)) {
        event.preventDefault();
        if (matchItems.length > 0) reviewNext();
        else reviewNextUpdate();
      } else if (key === "j" && visibleMatchItems.length > 0) {
        event.preventDefault();
        moveMatchFocus(1);
      } else if (key === "k" && visibleMatchItems.length > 0) {
        event.preventDefault();
        moveMatchFocus(-1);
      } else if (event.key === "Enter" && focusedMatchIndex >= 0) {
        if (
          event.target !== document.body &&
          event.target !== document.documentElement
        )
          return;
        const target = visibleMatchItems[focusedMatchIndex];
        if (target) {
          event.preventDefault();
          openReview(target);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    hasActiveModal,
    matchItems.length,
    updateItems.length,
    visibleMatchItems,
    focusedMatchIndex,
    moveMatchFocus,
    reviewNext,
    reviewNextUpdate,
    openReview,
  ]);
  const refresh = updates.data?.refresh;
  const refreshing = ["queued", "running"].includes(refresh?.status ?? "");
  const refreshNow = useMutation({
    mutationFn: api.refreshMatchedSeries,
    onSuccess: () => {
      // As for the scan: the card shows the refresh Task's own status.
      void qc.invalidateQueries({ queryKey: queryKeys.homeUpdates() });
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
    },
    onError: notifyError("Could not check for provider updates"),
  });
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
    !!matches.data?.configured &&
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
  const scanNoun = scan?.type === "scan-downloaded" ? "galleries" : "series";

  // One quiet live region: it changes only when the scan starts or settles, not on every progress poll.
  const scanAnnouncement = !matches.data?.configured
    ? ""
    : scanning
      ? "Matching scan running."
      : scanFailed
        ? "Last scan failed."
        : scanStale
          ? "Daily scans look overdue."
          : scan?.status === "cancelled"
            ? "Last scan cancelled."
            : scan?.finishedAt
              ? "Matching scan finished."
              : "";
  const scanLine = !matches.data?.configured ? null : scanning ? (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted">
      <span>
        {scan?.progressTotal
          ? `Checking ${scan.progressCurrent} of ${scan.progressTotal} ${scanNoun}`
          : `Checking your unmatched ${scanNoun}…`}
      </span>
      <div className="flex flex-wrap items-center gap-3">
        {scan?.id && (
          <Button
            size="sm"
            variant="ghost"
            disabled={cancelScan.isPending}
            onClick={() => cancelScan.mutate(scan.id)}
          >
            {cancelScan.isPending ? (
              <Spinner className="h-3.5 w-3.5" />
            ) : (
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            Cancel scan
          </Button>
        )}
        <PrefetchLink
          to="/jobs"
          className="font-medium text-primary underline-offset-4 hover:underline max-lg:inline-flex max-lg:min-h-11 max-lg:items-center pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
        >
          View task
        </PrefetchLink>
      </div>
    </div>
  ) : scanFailed ? (
    <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-danger">
      <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span>Last scan failed.</span>
      <button
        type="button"
        onClick={() => scanNow.mutate()}
        disabled={scanBusy}
        className="font-medium underline underline-offset-4 disabled:opacity-50 max-lg:min-h-11 pointer-coarse:min-h-11"
      >
        Retry
      </button>
      <PrefetchLink to="/jobs" className="underline underline-offset-4">
        View task
      </PrefetchLink>
    </p>
  ) : scanStale ? (
    <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-warning">
      <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span>
        Last checked {timeAgo(scan?.finishedAt)}. Daily scans look overdue.
      </span>
      <PrefetchLink to="/jobs" className="underline underline-offset-4">
        Check Tasks
      </PrefetchLink>
    </p>
  ) : scan?.status === "cancelled" ? (
    <p className="mt-3 text-xs text-muted">
      Last scan cancelled. Scan again when you’re ready.
    </p>
  ) : (
    <p className="mt-3 text-xs text-muted">
      {scan?.finishedAt
        ? `Checked ${timeAgo(scan.finishedAt)} · Scans daily`
        : "Scans daily · Candidates are reviewed before syncing"}
    </p>
  );
  const scanButton = (
    <Button
      variant="outline"
      size="sm"
      disabled={scanBusy || !matches.data?.configured}
      onClick={() => scanNow.mutate()}
    >
      {scanBusy ? (
        <Spinner />
      ) : (
        <Search aria-hidden="true" className="h-3.5 w-3.5" />
      )}
      {scanning ? "Scanning…" : "Scan now"}
    </Button>
  );
  const activityItems = (activity.data ?? []).filter(
    (item) => !kavitaMissing || item.action === "downloaded"
  );
  const visibleActivityItems = activityItems.slice(0, 6);
  const failedActivityCount = activityItems.filter(
    (item) => item.action === "failed"
  ).length;

  const recommendations = (
    <section
      aria-labelledby="home-recommendations"
      className="min-w-0 space-y-4"
    >
      <SectionHeading
        id="home-recommendations"
        title="Recommended galleries"
        inline
        description={
          recs?.mode === "popular"
            ? "Popular picks to get you started. Your library and feedback shape future recommendations."
            : "Daily picks from your library and preferences."
        }
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <Button
            variant="outline"
            size="sm"
            disabled={recsRefreshing || recsLoading}
            onClick={() => void doRefreshRecs()}
          >
            <RefreshCw
              aria-hidden="true"
              className={cn("h-3.5 w-3.5", recsRefreshing && "animate-spin")}
            />
            {recsRefreshing ? "Refreshing…" : "Refresh picks"}
          </Button>
          <SectionLink to="/downloader?tab=recommend">
            View all picks
          </SectionLink>
        </div>
      </SectionHeading>
      {dismissedGalleries.length > 0 && !recUndoHidden && (
        <SessionUndoBar
          summary={`Hidden from picks: ${dismissedGalleries[dismissedGalleries.length - 1].title}${dismissedGalleries.length > 1 ? ` (+${dismissedGalleries.length - 1} more)` : ""}`}
          pending={feedbackPending !== null || recsRefreshing}
          onUndo={() =>
            void undoDismissGallery(
              dismissedGalleries[dismissedGalleries.length - 1]
            )
          }
          onDismiss={() => setRecUndoHidden(true)}
        />
      )}
      {recsLoading && !recs ? (
        <div
          role="status"
          aria-label="Loading recommendations"
          className="flex gap-3 overflow-hidden xl:grid xl:grid-cols-6"
        >
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <Skeleton
              key={i}
              className="aspect-[3/5] w-40 shrink-0 rounded-xl xl:w-auto"
            />
          ))}
        </div>
      ) : recsFailed ? (
        <ErrorState
          title="Could not load recommendations"
          description={recsError?.message}
          onRetry={() => void refetchRecs()}
        />
      ) : !recommendationItems.length ? (
        <div className="rounded-xl border border-border bg-surface">
          <EmptyState
            compact
            icon={<Sparkles className="h-5 w-5" />}
            title="No recommendations yet"
            description={
              <>
                Try Refresh picks, or{" "}
                <PrefetchLink
                  to="/downloader"
                  className="font-medium text-primary underline underline-offset-4"
                >
                  browse Discover
                </PrefetchLink>{" "}
                to find galleries and build your preferences.
              </>
            }
          />
        </div>
      ) : (
        <>
          <ul
            aria-label="Recommended galleries"
            className="-m-1 flex snap-x snap-mandatory gap-3 overflow-x-auto p-1 xl:grid xl:grid-cols-6 xl:overflow-visible"
          >
            {recommendationItems.map((item, index) => {
              const key = `${item.source}:${item.galleryId}`;
              return (
                <li
                  key={key}
                  className="w-40 shrink-0 snap-start xl:w-auto [&>article]:h-full"
                >
                  <GalleryCard
                    item={item}
                    priority={recsFirst && index < PRIORITY_COVERS}
                    onOpen={setSelected}
                    onDownload={handleStartDownload}
                    downloadSetup={setup.status}
                    starting={pendingKeys.has(key)}
                    display="recommendation"
                    quietAction
                    compact
                    reasons={item.reasons}
                    ownership={ownershipFor(key)}
                    feedback={{
                      pending:
                        feedbackPending !== null ||
                        recsRefreshing ||
                        recsLoading,
                      onOpen: setFeedbackItem,
                    }}
                  />
                </li>
              );
            })}
          </ul>
          {recommendationItems.length > 2 && (
            <p className="text-xs text-muted xl:hidden">
              Swipe horizontally to browse picks →
            </p>
          )}
        </>
      )}
    </section>
  );

  const updatesSection = (updateItems.length > 0 ||
    refreshing ||
    refresh?.status === "failed" ||
    recentlyDismissedUpdates.length > 0) && (
    <section
      aria-labelledby="home-updates"
      className="min-w-0 rounded-xl border border-border bg-surface p-4 sm:p-5"
    >
      <SectionHeading
        id="home-updates"
        title="Provider updates"
        count={updateItems.length}
        countLabel="series"
        description="The sources your series are matched to changed since you last applied them. Only the exact match is checked; nothing changes until you apply."
      >
        <div className="flex flex-wrap items-center gap-2">
          {updateItems.length > 0 && (
            <Button size="sm" onClick={reviewNextUpdate}>
              Review next
              <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={refreshing || refreshNow.isPending}
            onClick={() => refreshNow.mutate()}
          >
            {refreshing || refreshNow.isPending ? (
              <Spinner />
            ) : (
              <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {refreshing ? "Checking…" : "Check now"}
          </Button>
        </div>
      </SectionHeading>
      {refreshing ? (
        <>
          <p className="mt-3 text-xs text-muted">
            {refresh?.progressTotal
              ? `Checking ${refresh.progressCurrent} of ${refresh.progressTotal} matched series`
              : "Checking your matched series…"}
          </p>
          <ProgressBar
            className="mt-3"
            label="Provider update check progress"
            value={refresh?.progressCurrent ?? 0}
            max={refresh?.progressTotal ?? 0}
            active
          />
        </>
      ) : refresh?.status === "failed" ? (
        <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-danger">
          <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
          <span>The last update check failed.</span>
          <button
            type="button"
            onClick={() => refreshNow.mutate()}
            disabled={refreshing || refreshNow.isPending}
            className="font-medium underline underline-offset-4 disabled:opacity-50 max-lg:min-h-11 pointer-coarse:min-h-11"
          >
            Retry
          </button>
          <PrefetchLink to="/jobs" className="underline underline-offset-4">
            View task
          </PrefetchLink>
        </p>
      ) : refresh?.finishedAt ? (
        <p className="mt-3 text-xs text-muted">
          Checked {timeAgo(refresh.finishedAt)}
        </p>
      ) : null}
      {recentlyDismissedUpdates.length > 0 && (
        <SessionUndoBar
          summary={`Dismissed update: ${recentlyDismissedUpdates[recentlyDismissedUpdates.length - 1].name}${recentlyDismissedUpdates.length > 1 ? ` (+${recentlyDismissedUpdates.length - 1} more)` : ""}`}
          pending={restoringUpdates}
          onUndo={() =>
            void restoreDismissedUpdates([
              recentlyDismissedUpdates[recentlyDismissedUpdates.length - 1],
            ])
          }
          onUndoAll={
            recentlyDismissedUpdates.length > 1
              ? () => void restoreDismissedUpdates(recentlyDismissedUpdates)
              : undefined
          }
          onDismiss={() => setRecentlyDismissedUpdates([])}
        />
      )}
      {updateItems.length > 0 && (
        <ul className="mt-4 divide-y divide-border">
          {updateItems.map((item, index) => (
            <li key={item.seriesId} className="min-w-0 py-4">
              <div className="relative flex min-w-0 items-start gap-3">
                <div aria-hidden="true" className="shrink-0 self-start">
                  <Cover
                    url={item.cover ?? item.candidateCoverUrl}
                    title={item.name}
                    priority={index < 2}
                    className="h-[4.5rem] w-12 rounded-md"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <h3>
                    <button
                      type="button"
                      onClick={() => openUpdateReview(item)}
                      className="ui-title-trigger break-words text-left text-sm font-medium underline-offset-4 hover:text-primary hover:underline"
                    >
                      {item.name}
                    </button>
                  </h3>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                    {item.libraryName && (
                      <span className="break-words">{item.libraryName}</span>
                    )}
                    <ProviderBadge id={item.providerId} />
                    {openedUpdateIds.has(item.seriesId) && (
                      <Badge tone="muted">Viewed</Badge>
                    )}
                  </div>
                  <ul
                    aria-label={`What changed for ${item.name}`}
                    className="mt-2 flex flex-wrap gap-1.5"
                  >
                    {item.changes.map((change) => (
                      <li key={change.field} className="min-w-0 max-w-full">
                        <Badge
                          tone="muted"
                          className="max-w-full whitespace-normal break-words"
                        >
                          {change.summary}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                  <div className="relative z-10 mt-2.5 flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openUpdateReview(item)}
                      aria-label={`Review update: ${item.name}`}
                    >
                      Review update
                      <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={dismissingUpdates.has(item.seriesId)}
                      onClick={() => void dismissUpdate(item)}
                      aria-label={`Dismiss update: ${item.name}`}
                    >
                      {dismissingUpdates.has(item.seriesId) ? (
                        <Spinner />
                      ) : (
                        <X aria-hidden="true" className="h-3.5 w-3.5" />
                      )}
                      Dismiss
                    </Button>
                  </div>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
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
          {scanButton}
          <Button
            variant="outline"
            size="sm"
            disabled={refreshing || refreshNow.isPending}
            onClick={() => refreshNow.mutate()}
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
      {recentlyRejected.length > 0 && (
        <SessionUndoBar
          summary={`Marked not a match: ${recentlyRejected[recentlyRejected.length - 1].name}${recentlyRejected.length > 1 ? ` (+${recentlyRejected.length - 1} more)` : ""}`}
          pending={restoringMatches}
          onUndo={() =>
            void restoreRejectedMatches([
              recentlyRejected[recentlyRejected.length - 1],
            ])
          }
          onUndoAll={
            recentlyRejected.length > 1
              ? () => void restoreRejectedMatches(recentlyRejected)
              : undefined
          }
          onDismiss={() => setRecentlyRejected([])}
        />
      )}
      {recentlyDismissedUpdates.length > 0 && (
        <SessionUndoBar
          summary={`Dismissed update: ${recentlyDismissedUpdates[recentlyDismissedUpdates.length - 1].name}${recentlyDismissedUpdates.length > 1 ? ` (+${recentlyDismissedUpdates.length - 1} more)` : ""}`}
          pending={restoringUpdates}
          onUndo={() =>
            void restoreDismissedUpdates([
              recentlyDismissedUpdates[recentlyDismissedUpdates.length - 1],
            ])
          }
          onUndoAll={
            recentlyDismissedUpdates.length > 1
              ? () => void restoreDismissedUpdates(recentlyDismissedUpdates)
              : undefined
          }
          onDismiss={() => setRecentlyDismissedUpdates([])}
        />
      )}
      {recentlyDismissedFinds.length > 0 && (
        <SessionUndoBar
          summary={
            recentlyDismissedFinds.length === 1
              ? `Dismissed: ${recentlyDismissedFinds[0].title}`
              : `Dismissed ${recentlyDismissedFinds.length} finds`
          }
          pending={restoringFinds}
          onUndo={() =>
            void restoreDismissedFinds(recentlyDismissedFinds.slice(-1))
          }
          onUndoAll={
            recentlyDismissedFinds.length > 1
              ? () => void restoreDismissedFinds(recentlyDismissedFinds)
              : undefined
          }
          onDismiss={() => setRecentlyDismissedFinds([])}
        />
      )}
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
        <section
          aria-labelledby="home-matches"
          className="min-w-0 rounded-xl border border-border bg-surface p-4 sm:p-5"
        >
          <SectionHeading
            id="home-matches"
            title="Matches to review"
            count={matches.data?.configured ? matchItems.length : undefined}
            countLabel="candidates"
            description="Suggested metadata for series that don’t have a match yet."
          >
            <div className="flex flex-wrap items-center gap-2">
              {matchItems.length > 0 && (
                <Button size="sm" onClick={reviewNext} title="Review next (R)">
                  Review next
                  <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
                </Button>
              )}
              {matches.data?.configured && scanButton}
            </div>
          </SectionHeading>
          <p role="status" className="sr-only">
            {scanAnnouncement}
          </p>
          {scanLine}
          {scanning && (
            <ProgressBar
              className="mt-3"
              label="Matching scan progress"
              value={scan?.progressCurrent ?? 0}
              max={scan?.progressTotal ?? 0}
              active
            />
          )}
          {scanPartial && (
            <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-warning">
              <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
              Some providers could not be checked.
              <PrefetchLink to="/jobs" className="underline underline-offset-4">
                View scan details
              </PrefetchLink>
            </p>
          )}
          {recentlyRejected.length > 0 && (
            <SessionUndoBar
              summary={`Marked not a match: ${recentlyRejected[recentlyRejected.length - 1].name}${recentlyRejected.length > 1 ? ` (+${recentlyRejected.length - 1} more)` : ""}`}
              pending={restoringMatches}
              onUndo={() =>
                void restoreRejectedMatches([
                  recentlyRejected[recentlyRejected.length - 1],
                ])
              }
              onUndoAll={
                recentlyRejected.length > 1
                  ? () => void restoreRejectedMatches(recentlyRejected)
                  : undefined
              }
              onDismiss={() => setRecentlyRejected([])}
            />
          )}
          {matches.isPending ? (
            <LoadingRows />
          ) : matches.isError ? (
            <ErrorState
              title="Could not load matching candidates"
              description={matches.error.message}
              onRetry={() => void matches.refetch()}
            />
          ) : !matchItems.length ? (
            <p className="mt-4 flex items-start gap-2 text-sm text-muted">
              <Link2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
              {scanning
                ? "Looking for candidates. You can keep browsing while the scan runs."
                : "No candidates waiting. Rejected candidates stay hidden; different ones can appear after the next scan."}
            </p>
          ) : (
            <>
              <ul className="mt-4 divide-y divide-border">
                {visibleMatchItems.map((item, index) => {
                  const band = matchBand(item.candidate.score),
                    candidateCover = item.candidate.coverUrl;
                  const sameTitle =
                    item.candidate.title.trim().toLowerCase() ===
                    item.name.trim().toLowerCase();
                  const priority = index < 2;
                  return (
                    <li
                      key={item.seriesId}
                      ref={(node) => {
                        if (node) matchRowRefs.current.set(index, node);
                        else matchRowRefs.current.delete(index);
                      }}
                      className={cn(
                        "min-w-0 py-4 transition-colors",
                        focusedMatchIndex === index &&
                          "-mx-2 rounded-lg bg-primary/5 px-2"
                      )}
                    >
                      <div className="relative grid min-w-0 grid-cols-[9.375rem_minmax(0,1fr)] gap-x-3 sm:grid-cols-[13.375rem_minmax(0,1fr)] sm:grid-rows-[auto_1fr]">
                        <div
                          aria-hidden="true"
                          className="flex shrink-0 items-start gap-1 self-start sm:row-span-2"
                        >
                          <CoverWithLabel
                            url={item.cover ?? undefined}
                            title={item.name}
                            label="Current"
                            priority={priority}
                          />
                          <ArrowRight className="mt-11 h-3.5 w-3.5 shrink-0 text-muted sm:mt-16" />
                          {candidateCover ? (
                            <CoverWithLabel
                              url={candidateCover}
                              title={item.candidate.title}
                              label="Proposed"
                              priority={priority}
                            />
                          ) : (
                            <MissingProposedCover />
                          )}
                        </div>
                        <div className="min-w-0">
                          <h3>
                            <button
                              type="button"
                              onClick={() => openReview(item)}
                              className="ui-title-trigger break-words text-left text-sm font-medium underline-offset-4 hover:text-primary hover:underline"
                            >
                              {item.name}
                            </button>
                          </h3>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                            <span className="break-words">
                              {item.libraryName}
                            </span>
                            {openedIds.has(item.seriesId) && (
                              <Badge tone="muted">Viewed</Badge>
                            )}
                          </div>
                          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                            <Badge tone={band.tone} className="tabular-nums">
                              <span className="sr-only">Confidence: </span>
                              {band.label} ·{" "}
                              {Math.round(item.candidate.score * 100)}%
                            </Badge>
                            <span className="sr-only">
                              Proposed match from{" "}
                            </span>
                            <ProviderBadge id={item.candidate.providerId} />
                            {!sameTitle && (
                              <span className="min-w-0 break-words text-xs text-muted">
                                {item.candidate.title}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="relative z-10 col-span-2 mt-3 flex flex-wrap items-center gap-2 sm:col-span-1 sm:col-start-2 sm:self-start">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => openReview(item)}
                            aria-label={`Review match: ${item.name}`}
                          >
                            Review match
                            <ArrowRight
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                            />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={rejectedIds.has(item.seriesId)}
                            onClick={() => void reject(item)}
                            aria-label={`Not a match: ${item.name}`}
                          >
                            {rejectedIds.has(item.seriesId) ? (
                              <Spinner />
                            ) : (
                              <X aria-hidden="true" className="h-3.5 w-3.5" />
                            )}
                            Not a match
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <Pager
                  page={currentMatchPage}
                  count={matchPageCount}
                  onPageChange={setMatchPage}
                />
                <span className="hidden text-xs text-muted lg:inline">
                  Keys: R review next · J/K move · Enter open
                </span>
              </div>
            </>
          )}
          {uncertainCount > 0 && (
            <p className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border pt-4 text-sm text-muted">
              <ShieldQuestion
                aria-hidden="true"
                className="h-4 w-4 shrink-0 text-warning"
              />
              <span>
                {uncertainCount} matched{" "}
                {uncertainCount === 1 ? "series has" : "series have"} low
                confidence.
              </span>
              <PrefetchLink
                to="/libraries/review"
                className="font-medium text-primary underline-offset-4 hover:underline max-lg:inline-flex max-lg:min-h-11 max-lg:items-center pointer-coarse:min-h-11"
              >
                Open the review queue
              </PrefetchLink>
            </p>
          )}
        </section>
      )}

      <div className="flex min-w-0 flex-col gap-6">
        <section
          aria-labelledby="home-inbox"
          className="min-w-0 rounded-xl border border-border bg-surface p-4 sm:p-5"
        >
          <SectionHeading
            id="home-inbox"
            title="New in Following"
            count={feed.data?.inboxCount}
            countLabel="unreviewed"
            description="New finds from searches you follow. Dismissed finds stay in All finds."
          >
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              {discoveryItems.length > 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="-ml-2.5 sm:ml-0"
                  disabled={discoveryItems.every((item) =>
                    reviewingKeys.has(`${item.source}:${item.galleryId}`)
                  )}
                  onClick={() => void dismissFinds(discoveryItems)}
                >
                  <X aria-hidden="true" className="h-3.5 w-3.5" />
                  {inboxCount > discoveryItems.length
                    ? `Dismiss these ${discoveryItems.length}`
                    : "Dismiss all"}
                </Button>
              )}
              <SectionLink to="/downloader?tab=watched">
                Open Following
              </SectionLink>
            </div>
          </SectionHeading>
          {recentlyDismissedFinds.length > 0 && (
            <SessionUndoBar
              summary={
                recentlyDismissedFinds.length === 1
                  ? `Dismissed: ${recentlyDismissedFinds[0].title}`
                  : `Dismissed ${recentlyDismissedFinds.length} finds`
              }
              pending={restoringFinds}
              onUndo={() =>
                void restoreDismissedFinds(recentlyDismissedFinds.slice(-1))
              }
              onUndoAll={
                recentlyDismissedFinds.length > 1
                  ? () => void restoreDismissedFinds(recentlyDismissedFinds)
                  : undefined
              }
              onDismiss={() => setRecentlyDismissedFinds([])}
            />
          )}
          {feed.isPending ? (
            <LoadingRows />
          ) : feed.isError ? (
            <ErrorState
              title="Could not load new finds"
              description={feed.error.message}
              onRetry={() => void feed.refetch()}
            />
          ) : !discoveryItems.length ? (
            <p className="mt-4 flex items-start gap-2 text-sm text-muted">
              <Inbox aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
              Nothing new from the searches you follow. Results appear here when
              they turn up.
            </p>
          ) : (
            <>
              <ul className="mt-4 divide-y divide-border">
                {discoveryItems.map((item, index) => {
                  const key = `${item.source}:${item.galleryId}`;
                  return (
                    <FollowingRow
                      key={key}
                      item={item}
                      label={feed.data?.items[index]?.watchLabel}
                      ownership={ownershipFor(key)}
                      starting={pendingKeys.has(key)}
                      reviewing={reviewingKeys.has(key)}
                      setupStatus={setup.status}
                      priority={index < 2}
                      onOpen={setSelected}
                      onDownload={handleStartDownload}
                      onDismiss={dismissSingle}
                    />
                  );
                })}
              </ul>
              {inboxCount > discoveryItems.length && (
                <p className="mt-3 text-xs text-muted">
                  Showing {discoveryItems.length} of {inboxCount}. The rest are
                  waiting in Following.
                </p>
              )}
            </>
          )}
        </section>
        {updatesSection}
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

      <section
        aria-labelledby="home-activity"
        className="min-w-0 border-t border-border pt-6"
      >
        <SectionHeading
          id="home-activity"
          title="Recent activity"
          description={
            kavitaMissing
              ? "Your latest downloads."
              : "Your latest matches, downloads, and library updates."
          }
        >
          <SectionLink to="/jobs">View tasks</SectionLink>
        </SectionHeading>
        {activity.isPending ? (
          <LoadingRows />
        ) : activity.isError ? (
          <ErrorState
            title="Could not load recent activity"
            description={activity.error.message}
            onRetry={() => void activity.refetch()}
          />
        ) : !visibleActivityItems.length ? (
          <EmptyState
            compact
            icon={<History className="h-5 w-5" />}
            title="No activity yet"
            description={
              kavitaMissing
                ? "Finished downloads will show up here."
                : "Matching a gallery or finishing a download will show up here."
            }
          />
        ) : (
          <ul className="mt-4 divide-y divide-border">
            {visibleActivityItems.map((item) => {
              const meta = activityMeta[item.action] ?? {
                  label: item.action,
                  icon: Link2,
                  tone: "muted" as const,
                },
                Icon = meta.icon;
              const failed = item.action === "failed";
              const seriesId = failed ? activitySeriesId(item.href) : null;
              return (
                <li key={item.id} className="min-w-0 py-3">
                  <div className="relative flex min-h-11 min-w-0 items-start gap-3">
                    <span
                      className={cn(
                        "mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
                        activityToneClass[meta.tone]
                      )}
                    >
                      <Icon aria-hidden="true" className="h-3.5 w-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h3>
                        <PrefetchLink
                          to={item.href}
                          className="ui-title-trigger break-words text-sm font-medium underline-offset-4 hover:text-primary hover:underline"
                        >
                          {item.title}
                        </PrefetchLink>
                      </h3>
                      <div className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted">
                        <span
                          className={cn(failed && "font-medium text-danger")}
                        >
                          {meta.label}
                        </span>
                        <time
                          dateTime={toIsoUtc(item.createdAt)}
                          title={new Date(
                            toIsoUtc(item.createdAt)
                          ).toLocaleString()}
                        >
                          {timeAgo(item.createdAt)}
                        </time>
                      </div>
                    </div>
                  </div>
                  {failed && (
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-11">
                      <p
                        className="w-full break-words text-pretty text-xs text-muted"
                        title={item.detail ?? undefined}
                      >
                        {friendlyActivityError(item.detail)}
                      </p>
                      {seriesId !== null && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={retryingSeriesIds.has(seriesId)}
                          onClick={() =>
                            void retryActivitySync(seriesId, item.title)
                          }
                        >
                          {retryingSeriesIds.has(seriesId) ? (
                            <Spinner className="h-3.5 w-3.5" />
                          ) : (
                            <RotateCcw
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                            />
                          )}
                          Retry sync
                        </Button>
                      )}
                      <PrefetchLink
                        to={item.href}
                        className="inline-flex min-h-9 items-center text-xs font-medium text-primary underline-offset-4 hover:underline max-lg:min-h-11 pointer-coarse:min-h-11"
                      >
                        Open series
                      </PrefetchLink>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <React.Suspense fallback={null}>
        {feedbackItem && (
          <GalleryFeedbackDialog
            item={feedbackItem}
            feedback={feedbackQuery.data}
            pending={feedbackPending !== null || recsRefreshing || recsLoading}
            onClose={() => setFeedbackItem(null)}
            onAction={(request) => void updateFeedback(request)}
            onDismiss={() => void handleDismissRecommendation(feedbackItem)}
          />
        )}
        {review && (
          <CandidateReview
            key={review.seriesId}
            item={review}
            onClose={() => {
              setReview(null);
              void qc.invalidateQueries({ queryKey: queryKeys.homeMatches() });
            }}
          />
        )}
        {updateReview && (
          <UpdateReview
            key={updateReview.seriesId}
            item={updateReview}
            onClose={() => {
              setUpdateReview(null);
              void qc.invalidateQueries({ queryKey: queryKeys.homeUpdates() });
            }}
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
