import * as React from "react";
import { Link, useSearchParams } from "react-router";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  Download as DownloadIcon,
  Pause,
  Play,
  XCircle,
  RotateCcw,
  Trash2,
  CheckCircle2,
  FileArchive,
  FolderOpen,
  FileText,
  Copy,
  AlertTriangle,
  Library,
  ImageOff,
  ArrowUpToLine,
} from "lucide-react";
import {
  MAX_AUTO_RETRIES,
  downloadActions,
  downloadNeedsAttention,
  isSettled,
} from "../../../../server/src/contracts/downloads";
import {
  DOWNLOAD_PHASE_LOOK,
  downloadBar,
  downloadProgress,
  inPhase,
  pagesDownloaded,
  whosePhase,
  working,
} from "../../lib/downloadPhase";
import {
  downloadHistory,
  downloadsCompleted,
  type DownloadTask,
} from "../../lib/api/downloads";
import {
  useDownloadActions,
  useDownloadControlPending,
  useDownloadsQuery,
  useDownloadsSelector,
} from "../../lib/DownloadsContext";
import { useNowUntil } from "../../lib/useNow";
import { retryWaitReason } from "../../lib/downloadErrors";
import { toast } from "../../lib/toast";
import { cn, timeAgo, toIsoUtc } from "../../lib/utils";
import { formatBytes, formatEta, formatSpeed } from "../../lib/format";
import {
  Button,
  Badge,
  EmptyState,
  ProgressBar,
  ErrorState,
  Skeleton,
  Spinner,
  SegmentedControl,
  InlineConfirm,
} from "../../components/ui";
import { DownloadFailure } from "./DownloadSetup";
import { DownloadPhaseBadge, SourceBadge } from "./GalleryCard";
import { SOURCE_LABELS } from "./state";
import { useDownloaderTransitions } from "./motion";
import { QUERY_STALE_TIME, queryKeys } from "../../lib/queryKeys";
import { useDownloadLibrary } from "./useDownloadLibrary";
import { lazyDialog } from "../../lib/lazyPart";

const ComicInfoModal = lazyDialog(
  () =>
    import("../../components/ComicInfoModal").then((module) => ({
      default: module.ComicInfoModal,
    })),
  (props) => props.onClose
);

/** Completed rows shown before "Show all" in the combined view. */
const HISTORY_PREVIEW = 5;
const HISTORY_PAGE = 50;
const touch = "max-lg:min-h-11 pointer-coarse:min-h-11";

type Filter = "all" | "active" | "failed" | "completed";
type RowAction = "pause" | "resume" | "cancel" | "retry" | "prioritize";
type Confirmable = "cancel" | "remove";
type Confirmation = { id: number; action: Confirmable };

const titleOf = (task: DownloadTask) =>
  task.title ?? `Gallery ${task.galleryId}`;
const time = (iso: string | null | undefined) =>
  iso ? new Date(toIsoUtc(iso)).getTime() || 0 : 0;
const isCancelled = inPhase("cancelled");
const isRetryWait = inPhase("retry-wait");
const isQueued = inPhase("queued");
const isPaused = inPhase("paused");
const isRealFailure = whosePhase(downloadNeedsAttention);

/** The order work actually happens in: moving now, retrying, the queue as the worker claims it, then paused. */
function workOrder(task: DownloadTask): number {
  return working(task) ? 0 : isRetryWait(task) ? 1 : isQueued(task) ? 2 : 3;
}
function sortUnsettled(tasks: DownloadTask[]): DownloadTask[] {
  return [...tasks].toSorted(
    (a, b) =>
      workOrder(a) - workOrder(b) ||
      (isQueued(a) && isQueued(b)
        ? (b.priority ?? 0) - (a.priority ?? 0)
        : 0) ||
      a.id - b.id
  );
}
/** Newest finish first; parses each timestamp once instead of inside the comparator. */
function sortByFinished(tasks: DownloadTask[]): DownloadTask[] {
  return tasks
    .map((task) => ({ task, finishedAt: time(task.finishedAt) }))
    .toSorted((a, b) => b.finishedAt - a.finishedAt || b.task.id - a.task.id)
    .map(({ task }) => task);
}

const selectUnsettled = (tasks: DownloadTask[]) =>
  sortUnsettled(tasks.filter(whosePhase((phase) => !isSettled(phase))));

// React Query retains the selected arrays and counts through progress ticks.
// The Manager can render its filters and history without observing live rows.
function selectManagerTasks(tasks: DownloadTask[]) {
  const failed: DownloadTask[] = [];
  const cancelled: DownloadTask[] = [];
  const liveCompleted: DownloadTask[] = [];
  let unsettledCount = 0;
  let retryingCount = 0;
  for (const task of tasks) {
    switch (task.state.type) {
      case "failed":
        failed.push(task);
        break;
      case "cancelled":
        cancelled.push(task);
        break;
      case "completed":
        liveCompleted.push(task);
        break;
      case "resolving":
      case "queued":
      case "downloading":
      case "packing":
      case "paused":
      case "retry-wait":
        unsettledCount++;
        if (isRetryWait(task)) retryingCount++;
    }
  }
  return {
    failed,
    cancelled,
    liveCompleted,
    unsettledCount,
    retryingCount,
    count: tasks.length,
    motionKey: tasks.map((task) => `${task.id}:${task.state.type}`).join(","),
  };
}

const EMPTY_MANAGER_TASKS = selectManagerTasks([]);
const EMPTY_UNSETTLED: DownloadTask[] = [];

function fileName(outputPath: string): string {
  return outputPath.split(/[\\/]/).filter(Boolean).pop() ?? outputPath;
}

const coverClass =
  "aspect-[3/4] w-12 shrink-0 self-start rounded-sm border border-border sm:w-14";

/** A finished row always keeps its cover column, so titles in the list stay aligned. */
function TaskCover({ id, folder }: { id: number; folder: boolean }) {
  const [failed, setFailed] = React.useState(false);
  if (failed) {
    return (
      <div
        aria-hidden="true"
        className={cn(
          coverClass,
          "flex items-center justify-center bg-surface-2 text-muted"
        )}
      >
        {folder ? (
          <FolderOpen className="h-4 w-4" />
        ) : (
          <ImageOff className="h-4 w-4" />
        )}
      </div>
    );
  }
  return (
    <img
      src={`/api/downloads/${id}/cover`}
      alt=""
      width={56}
      height={75}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className={cn(coverClass, "object-cover")}
    />
  );
}

/** Seconds tick on the shared second clock, so waiting retries don't own per-row timers. */
function RetryCountdown({ at }: { at: string }) {
  const target = time(at);
  const now = useNowUntil(1000, target);
  const seconds = Math.max(0, Math.round((target - now) / 1000));
  return (
    <span className="tabular-nums">
      {seconds <= 0
        ? "any moment now"
        : seconds < 60
          ? `in ${seconds}s`
          : `in ${Math.ceil(seconds / 60)} min`}
    </span>
  );
}

function LibraryLine({ taskId }: { taskId: number }) {
  const state = useDownloadLibrary(taskId);
  if (!state) return null;
  if (state.state === "importing") {
    return (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
        <Spinner /> Importing into Kavita…
        <Link
          className={cn(
            "inline-flex min-h-9 items-center text-primary underline underline-offset-4",
            touch
          )}
          to={`/jobs?job=${state.jobId}`}
        >
          View task
        </Link>
      </p>
    );
  }
  if (state.state === "failed") {
    return (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <AlertTriangle
          aria-hidden="true"
          className="h-4 w-4 shrink-0 text-warning"
        />
        <span title={state.message ?? undefined}>
          Kavita import didn’t finish.
        </span>
        <Link
          className={cn(
            "inline-flex min-h-9 items-center text-primary underline underline-offset-4",
            touch
          )}
          to={`/jobs?job=${state.jobId}`}
        >
          View task
        </Link>
      </p>
    );
  }
  const [series, ...others] = state.series;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Library aria-hidden="true" className="h-4 w-4 shrink-0 text-success" />
        <span className="shrink-0">In Kavita</span>
        {series && (
          <>
            <span aria-hidden="true" className="text-muted">
              ·
            </span>
            <Link
              className={cn(
                "inline-flex min-h-9 min-w-0 items-center truncate font-medium text-primary underline-offset-4 hover:underline",
                touch
              )}
              to={`/libraries?series=${series.id}`}
            >
              {series.name}
            </Link>
            {others.length > 0 && (
              <span className="shrink-0 text-muted">+{others.length}</span>
            )}
          </>
        )}
      </span>
      {state.review && series && (
        <Button asChild size="sm" variant="outline" className={touch}>
          <Link to={`/libraries?series=${series.id}&action=identify`}>
            Review metadata
          </Link>
        </Button>
      )}
    </div>
  );
}

function copyPath(value: string) {
  void navigator.clipboard.writeText(value).then(
    () => toast({ tone: "success", title: "Path copied" }),
    () => toast({ tone: "danger", title: "Could not copy the path" })
  );
}

interface RowProps {
  rowRef?: React.RefCallback<HTMLLIElement>;
  task: DownloadTask;
  /** "Next up" / "3rd in queue" for queued rows. */
  queueLabel?: string;
  canPrioritize?: boolean;
  confirming: Confirmable | null;
  onAction: (id: number, action: RowAction) => void;
  onRequest: (id: number, action: Confirmable) => void;
  onKeep: () => void;
  onConfirm: (id: number, action: Confirmable) => void;
  onEditComicInfo: (path: string) => void;
}

const DownloadRow = React.memo(function DownloadRow({
  rowRef,
  task,
  queueLabel,
  canPrioritize,
  confirming,
  onAction,
  onRequest,
  onKeep,
  onConfirm,
  onEditComicInfo,
}: RowProps) {
  const title = titleOf(task);
  // A control in flight: the row takes no other until the server answers.
  const busy = useDownloadControlPending(task.id);
  const source = SOURCE_LABELS[task.source] ?? task.source;
  const phase = task.state.type;
  const actions = downloadActions(phase);
  const counted = pagesDownloaded(task);
  const progress = downloadProgress(task);
  const eta =
    working(task) &&
    typeof task.bytesCurrent === "number" &&
    typeof task.bytesTotal === "number" &&
    task.bytesTotal > task.bytesCurrent
      ? formatEta(task.bytesTotal - task.bytesCurrent, task.speed)
      : "";
  const outputPath = task.state.type === "completed" ? task.outputPath : null;
  const completed = !!outputPath;
  const cancelled = isCancelled(task);
  const retryWait = isRetryWait(task);
  const failed = isRealFailure(task);
  const when = completed
    ? `Finished ${timeAgo(task.finishedAt ?? task.createdAt)}`
    : cancelled
      ? `Cancelled ${timeAgo(task.finishedAt ?? task.createdAt)}`
      : failed
        ? `Failed ${timeAgo(task.finishedAt ?? task.createdAt)}`
        : working(task) && task.startedAt
          ? `Started ${timeAgo(task.startedAt)}`
          : `Added ${timeAgo(task.createdAt)}`;
  const icon = (label: string, action: () => void, glyph: React.ReactNode) => (
    <Button
      size="icon"
      variant="ghost"
      aria-label={`${label}: ${title}`}
      title={label}
      disabled={busy}
      onClick={action}
    >
      {glyph}
    </Button>
  );

  return (
    <li
      ref={rowRef}
      data-history-id={rowRef ? task.id : undefined}
      data-download-id={completed || cancelled ? undefined : task.id}
      aria-busy={busy || undefined}
      className={cn(
        "flex min-w-0 gap-3 p-3 sm:p-4",
        cancelled && "bg-surface-2/40",
        (completed || cancelled || phase === "queued" || phase === "paused") &&
          "cv-row"
      )}
    >
      {completed && (
        <TaskCover id={task.id} folder={task.outputFormat === "folder"} />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
          {/* A 15rem floor lets the actions drop below the title on narrow rows instead of squeezing it. */}
          <div className="flex min-w-0 flex-1 basis-60 flex-col gap-1.5">
            <span
              className={cn(
                "min-w-0 break-words text-sm font-medium line-clamp-2",
                cancelled && "text-muted"
              )}
              title={title}
            >
              {title}
            </span>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
              {/* The Completed heading and the Kavita line already say it finished. */}
              {!completed && <DownloadPhaseBadge phase={phase} />}
              <SourceBadge source={task.source} />
              {queueLabel && (
                <span className="font-medium text-foreground">
                  {queueLabel}
                </span>
              )}
              <span>{when}</span>
              {task.outputFormat === "folder" && (
                <Badge tone="muted">Image folder</Badge>
              )}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1">
            {phase === "queued" &&
              canPrioritize &&
              icon(
                "Move to top of queue",
                () => onAction(task.id, "prioritize"),
                <ArrowUpToLine className="h-4 w-4" />
              )}
            {actions.pause &&
              icon(
                "Pause",
                () => onAction(task.id, "pause"),
                <Pause className="h-4 w-4" />
              )}
            {actions.resume &&
              icon(
                "Resume",
                () => onAction(task.id, "resume"),
                <Play className="h-4 w-4" />
              )}
            {retryWait && actions.retry && (
              <Button
                size="sm"
                variant="outline"
                className={touch}
                disabled={busy}
                onClick={() => onAction(task.id, "retry")}
              >
                <RotateCcw className="h-4 w-4" /> Retry now
              </Button>
            )}
            {failed && actions.retry && (
              <Button
                size="sm"
                className={touch}
                aria-label={`Retry ${title}`}
                disabled={busy}
                onClick={() => onAction(task.id, "retry")}
              >
                <RotateCcw className="h-4 w-4" /> Retry
              </Button>
            )}
            {outputPath && task.outputFormat === "cbz" && (
              <Button
                size="sm"
                variant="ghost"
                className={touch}
                aria-label={`Edit ComicInfo for ${title}`}
                title="Edit the ComicInfo.xml inside this archive"
                onClick={() => onEditComicInfo(outputPath)}
              >
                <FileText className="h-4 w-4" /> ComicInfo
              </Button>
            )}
            {(completed || cancelled) &&
              actions.retry &&
              icon(
                "Download again",
                () => onAction(task.id, "retry"),
                <DownloadIcon className="h-4 w-4" />
              )}
            {actions.cancel &&
              icon(
                "Cancel download",
                () => onRequest(task.id, "cancel"),
                <XCircle className="h-4 w-4" />
              )}
            {(completed ||
              cancelled ||
              failed ||
              (task.state.type === "completed" && !task.outputPath)) &&
              icon(
                "Remove from history",
                () => onRequest(task.id, "remove"),
                <Trash2 className="h-4 w-4" />
              )}
          </div>
        </div>

        {working(task) && (
          <>
            <ProgressBar
              active={phase === "downloading"}
              {...downloadBar(task)}
              label={`Download progress for ${title}`}
            />
            {!counted ? (
              <p className="text-xs text-muted">
                {DOWNLOAD_PHASE_LOOK[phase].label}
              </p>
            ) : (
              <div className="flex flex-col gap-1 text-xs text-muted sm:flex-row sm:items-center sm:justify-between">
                <span className="min-w-0 truncate">
                  {task.currentFile
                    ? `Saving ${task.currentFile}`
                    : "Starting…"}
                </span>
                <span className="min-w-0 break-words tabular-nums sm:text-right">
                  {`${counted.current} of ${counted.total} pages (${counted.percent}%)`}
                  {typeof task.bytesCurrent === "number" &&
                    (task.bytesCurrent > 0 || (task.bytesTotal ?? 0) > 0) &&
                    ` · ${formatBytes(task.bytesCurrent)}${(task.bytesTotal ?? 0) > 0 ? ` of ${formatBytes(task.bytesTotal)}` : ""}`}
                  {formatSpeed(task.speed) && ` · ${formatSpeed(task.speed)}`}
                  {eta && ` · ${eta}`}
                </span>
              </div>
            )}
          </>
        )}

        {phase === "paused" && progress && (
          <>
            <ProgressBar
              value={progress.current}
              max={progress.total}
              label={`Download progress for ${title}`}
            />
            <p className="text-xs tabular-nums text-muted">
              {DOWNLOAD_PHASE_LOOK.paused.label} at {progress.current} of{" "}
              {progress.total} pages ({progress.percent}%)
            </p>
          </>
        )}

        {task.state.type === "retry-wait" && (
          <p className="text-pretty text-sm">
            {retryWaitReason(task.errorMessage, task.errorCode, source)}{" "}
            <span className="text-muted">
              H-Tosho retries automatically{" "}
              <RetryCountdown at={task.state.retryAt} /> (attempt{" "}
              {task.state.retryCount} of {MAX_AUTO_RETRIES}).
            </span>
          </p>
        )}

        {failed && task.errorMessage && (
          <DownloadFailure
            message={task.errorMessage}
            code={task.errorCode}
            source={source}
          />
        )}

        {cancelled && task.progressCurrent > 0 && (
          <p className="text-xs tabular-nums text-muted">
            {task.progressCurrent} of {task.progressTotal || "?"} pages kept.
            Download again resumes from there.
          </p>
        )}

        {outputPath && (
          <div className="flex flex-col gap-1">
            <LibraryLine taskId={task.id} />
            <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
              {task.outputFormat === "cbz" ? (
                <FileArchive
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                />
              ) : (
                <FolderOpen
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                />
              )}
              <span className="min-w-0 truncate" title={outputPath}>
                {fileName(outputPath)}
              </span>
              {typeof navigator !== "undefined" && navigator.clipboard && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="shrink-0"
                  aria-label={`Copy the full path of ${title}`}
                  title="Copy full path"
                  onClick={() => copyPath(outputPath)}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </div>
        )}

        {confirming && (
          <RowConfirm
            task={task}
            action={confirming}
            onKeep={onKeep}
            onConfirm={onConfirm}
          />
        )}
      </div>
    </li>
  );
});

function RowConfirm({
  task,
  action,
  onKeep,
  onConfirm,
}: {
  task: DownloadTask;
  action: Confirmable;
  onKeep: () => void;
  onConfirm: (id: number, action: Confirmable) => void;
}) {
  if (action === "cancel") {
    const kept = task.progressCurrent > 0;
    const keepLabel = isRetryWait(task)
      ? "Keep the retry"
      : isQueued(task)
        ? "Keep in queue"
        : isPaused(task)
          ? "Keep paused"
          : "Keep downloading";
    return (
      <InlineConfirm
        label="Confirm cancelling this download"
        keepLabel={keepLabel}
        confirmLabel="Cancel download"
        icon={<XCircle className="h-4 w-4" />}
        onKeep={onKeep}
        onConfirm={() => onConfirm(task.id, "cancel")}
        controlClassName={touch}
      >
        <span className="font-semibold">Cancel this download?</span>{" "}
        {kept
          ? `The ${task.progressCurrent} pages already saved are kept, so Download again resumes from there.`
          : "It hasn’t saved any pages yet, so nothing is lost."}
      </InlineConfirm>
    );
  }
  const completed = task.state.type === "completed";
  return (
    <InlineConfirm
      label="Confirm removing this download from history"
      keepLabel="Keep"
      confirmLabel="Remove"
      icon={<Trash2 className="h-4 w-4" />}
      onKeep={onKeep}
      onConfirm={() => onConfirm(task.id, "remove")}
      controlClassName={touch}
    >
      <span className="font-semibold">Remove from history?</span>{" "}
      {completed
        ? "The file stays on disk and in Kavita. Discover may stop marking this gallery as downloaded."
        : "Its partly downloaded pages are deleted. Nothing in your library changes."}
    </InlineConfirm>
  );
}

function Section({
  id,
  title,
  count,
  countTone = "muted",
  description,
  actions,
  children,
}: {
  id: string;
  title: string;
  count: number;
  countTone?: "muted" | "danger";
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-labelledby={id}>
      <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <h2
            id={id}
            className="flex items-center gap-2 text-base font-semibold tracking-tight"
          >
            {title}
            <Badge tone={countTone} className="tabular-nums" aria-hidden="true">
              {count}
            </Badge>
            <span className="sr-only">
              , {count} {count === 1 ? "download" : "downloads"}
            </span>
          </h2>
          {description && (
            <p className="mt-0.5 text-pretty text-sm text-muted">
              {description}
            </p>
          )}
        </div>
        {actions && (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        )}
      </div>
      {children}
    </section>
  );
}

function RowList({
  children,
  listRef,
  windowed = false,
  onFocus,
  onBlur,
}: {
  children: React.ReactNode;
  listRef?: React.Ref<HTMLUListElement>;
  windowed?: boolean;
  onFocus?: React.FocusEventHandler<HTMLUListElement>;
  onBlur?: React.FocusEventHandler<HTMLUListElement>;
}) {
  return (
    <ul
      ref={listRef}
      data-windowed={windowed ? "" : undefined}
      onFocus={onFocus}
      onBlur={onBlur}
      className="min-w-0 divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface"
    >
      {children}
    </ul>
  );
}

/** Settled lists longer than this render only the rows near the viewport. */
const WINDOW_AFTER = 100;
const WINDOW_OVERSCAN = 8;
const ROW_ESTIMATE = 96;

function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight
    )
      return node;
  }
  return null;
}

/** First offset at or beyond a viewport boundary (strictly beyond at the top). */
function offsetIndex(offsets: number[], position: number, strict: boolean) {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (offsets[mid] < position || (strict && offsets[mid] === position))
      low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Spacer standing in for rows outside the window, so the scroll height stays true. */
function WindowGap({ height }: { height: number }) {
  if (height <= 0) return null;
  return (
    <li
      role="presentation"
      aria-hidden="true"
      data-window-gap=""
      // A gap resizes as rows are measured, so it must never anchor scrolling.
      style={{ height, overflowAnchor: "none" }}
    />
  );
}

/**
 * A settled list that mounts only the rows near the viewport once it grows past
 * WINDOW_AFTER rows. The focused row and the row being confirmed stay mounted
 * so keyboard focus and inline confirmations survive scrolling.
 */
const HistoryRows = React.memo(function HistoryRows({
  tasks,
  pinnedId,
  controls,
}: {
  tasks: DownloadTask[];
  pinnedId: number | null;
  controls: RowControls;
}) {
  const windowed = tasks.length > WINDOW_AFTER;
  const listRef = React.useRef<HTMLUListElement>(null);
  const [heights, setHeights] = React.useState<ReadonlyMap<number, number>>(
    () => new Map()
  );
  const [range, setRange] = React.useState({ start: 0, end: 0 });
  const [focusedId, setFocusedId] = React.useState<number | null>(null);
  // Offsets use measured heights, falling back to the measured average.
  const offsets = React.useMemo(() => {
    let known = 0;
    for (const height of heights.values()) known += height;
    const estimate = heights.size ? known / heights.size : ROW_ESTIMATE;
    const result = [0];
    let total = 0;
    for (const task of tasks) {
      total += heights.get(task.id) ?? estimate;
      result.push(total);
    }
    return result;
  }, [tasks, heights]);

  const observer = React.useRef<ResizeObserver | null>(null);
  const observeRow = React.useCallback((row: HTMLLIElement | null) => {
    if (!row) return undefined;
    observer.current?.observe(row, { box: "border-box" });
    return () => observer.current?.unobserve(row);
  }, []);

  const layout = React.useRef({ tasks, offsets });
  const updateWindow = React.useRef<(() => void) | null>(null);
  React.useLayoutEffect(() => {
    if (!windowed || !listRef.current) return undefined;
    const list = listRef.current;
    const measurements = new ResizeObserver((entries) => {
      // Recheck the end even when only the list (spacers or layout) grew.
      if (entries.some((entry) => entry.target === list)) schedule();
      setHeights((current) => {
        let next: Map<number, number> | undefined;
        for (const entry of entries) {
          const id = Number(entry.target.getAttribute("data-history-id"));
          const height = entry.borderBoxSize[0]?.blockSize;
          if (!height || !id || current.get(id) === height) continue;
          next ??= new Map(current);
          next.set(id, height);
        }
        return next ?? current;
      });
    });
    observer.current = measurements;
    // Re-entering windowed mode can mount rows before this effect runs.
    list
      .querySelectorAll("[data-history-id]")
      .forEach((row) => measurements.observe(row, { box: "border-box" }));

    const scroller = scrollParent(list);
    let viewTop = scroller?.getBoundingClientRect().top ?? 0;
    let endAnchor: { tasks: DownloadTask[]; scrollTop: number } | null = null;
    const update = () => {
      const currentLayout = layout.current;
      const viewHeight = scroller?.clientHeight ?? window.innerHeight;
      const scrollTop = scroller?.scrollTop ?? window.scrollY;
      const rect = list.getBoundingClientRect();
      const overshoot = rect.bottom - viewTop - viewHeight;
      // Preserve the end when measurements change, but allow scrolling away
      // and leave newly appended history below the reader.
      const adjustment =
        endAnchor?.tasks === currentLayout.tasks &&
        // Native scroll anchoring may follow part of the expansion. Only
        // moving back up beyond rounding error releases the end.
        scrollTop >= endAnchor.scrollTop - 1 &&
        overshoot > 1
          ? overshoot
          : 0;
      if (adjustment) {
        if (scroller) scroller.scrollTop = scrollTop + adjustment;
        else window.scrollBy(0, adjustment);
      }
      // Remember where the end was even before reaching it. A jump to the
      // bottom can race a size change before the scheduled scroll frame.
      endAnchor = {
        tasks: currentLayout.tasks,
        scrollTop: scrollTop + Math.max(0, overshoot),
      };
      const top = viewTop - rect.top + adjustment;
      const start = offsetIndex(currentLayout.offsets, top, true) - 1;
      const end = offsetIndex(currentLayout.offsets, top + viewHeight, false);
      const next = {
        start: Math.max(0, start - WINDOW_OVERSCAN),
        end: Math.min(currentLayout.tasks.length, end + WINDOW_OVERSCAN),
      };
      setRange((current) =>
        current.start === next.start && current.end === next.end
          ? current
          : next
      );
    };
    updateWindow.current = update;
    const target: HTMLElement | Window = scroller ?? window;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    const resize = () => {
      viewTop = scroller?.getBoundingClientRect().top ?? 0;
      schedule();
    };
    target.addEventListener("scroll", schedule, { passive: true });
    measurements.observe(list, { box: "border-box" });
    window.addEventListener("resize", resize);
    return () => {
      measurements.disconnect();
      observer.current = null;
      updateWindow.current = null;
      cancelAnimationFrame(frame);
      target.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", resize);
    };
  }, [windowed]);

  React.useLayoutEffect(() => {
    layout.current = { tasks, offsets };
    updateWindow.current?.();
  }, [tasks, offsets]);

  const indexOf = React.useMemo(
    () => new Map(tasks.map((task, index) => [task.id, index])),
    [tasks]
  );
  const start = Math.min(range.start, tasks.length);
  const end = Math.min(range.end, tasks.length);
  const shown = windowed
    ? [
        ...new Set([
          ...[pinnedId, focusedId].flatMap((id) => {
            const index = id === null ? undefined : indexOf.get(id);
            return index === undefined ? [] : [index];
          }),
          ...Array.from({ length: end - start }, (_, i) => start + i),
        ]),
      ].toSorted((a, b) => a - b)
    : [];
  const renderRow = (task: DownloadTask) => (
    <DownloadRow
      key={task.id}
      task={task}
      rowRef={windowed ? observeRow : undefined}
      confirming={pinnedId === task.id ? "remove" : null}
      {...controls}
    />
  );
  const onFocus = (event: React.FocusEvent<HTMLUListElement>) => {
    const row = event.target.closest<HTMLElement>("[data-history-id]");
    if (row) setFocusedId(Number(row.dataset.historyId));
  };
  const onBlur = (event: React.FocusEvent<HTMLUListElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setFocusedId(null);
  };

  if (!windowed) return <RowList>{tasks.map(renderRow)}</RowList>;

  const children: React.ReactNode[] = [];
  let cursor = 0;
  shown.forEach((index) => {
    children.push(
      <WindowGap
        key={`gap-${cursor}`}
        height={(offsets[index] ?? 0) - (offsets[cursor] ?? 0)}
      />,
      renderRow(tasks[index])
    );
    cursor = index + 1;
  });
  children.push(
    <WindowGap
      key={`gap-${cursor}`}
      height={(offsets[tasks.length] ?? 0) - (offsets[cursor] ?? 0)}
    />
  );
  return (
    <RowList listRef={listRef} windowed onFocus={onFocus} onBlur={onBlur}>
      {children}
    </RowList>
  );
});

function ordinal(n: number): string {
  const suffix =
    n % 100 >= 11 && n % 100 <= 13
      ? "th"
      : (({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ??
        "th");
  return `${n}${suffix}`;
}

type RowControls = Pick<
  RowProps,
  "onAction" | "onRequest" | "onKeep" | "onConfirm" | "onEditComicInfo"
>;

const ActiveSection = React.memo(function ActiveSection({
  confirm,
  controls,
}: {
  confirm: Confirmation | null;
  controls: RowControls;
}) {
  const unsettled = useDownloadsSelector(selectUnsettled) ?? EMPTY_UNSETTLED;
  const { pauseAll, resumeAll } = useDownloadActions();
  const downloadingTasks = unsettled.filter(working);
  const queued = unsettled.filter(isQueued);
  const paused = unsettled.filter(isPaused);
  const retrying = unsettled.filter(isRetryWait);
  const totalSpeed = downloadingTasks.reduce(
    (sum, task) => sum + (task.speed && task.speed > 0 ? task.speed : 0),
    0
  );
  const activeSummary = [
    downloadingTasks.length &&
      `${downloadingTasks.length} downloading${totalSpeed > 0 ? ` (${formatSpeed(totalSpeed)})` : ""}`,
    retrying.length &&
      `${retrying.length} ${retrying.length === 1 ? "retry" : "retries"} scheduled`,
    queued.length && `${queued.length} queued`,
    paused.length && `${paused.length} paused`,
  ]
    .filter(Boolean)
    .join(" · ");

  const queueLabels = new Map(
    queued.map((task, index) => [
      task.id,
      index === 0 ? "Next up" : `${ordinal(index + 1)} in queue`,
    ])
  );
  return (
    <Section
      id="downloads-active"
      title="Active"
      count={unsettled.length}
      description={activeSummary}
      actions={
        downloadingTasks.length > 0 || queued.length > 0 ? (
          <Button
            size="sm"
            variant="outline"
            className={touch}
            onClick={pauseAll}
          >
            <Pause className="h-4 w-4" /> Pause all
          </Button>
        ) : (
          paused.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              className={touch}
              onClick={resumeAll}
            >
              <Play className="h-4 w-4" /> Resume all
            </Button>
          )
        )
      }
    >
      <RowList>
        {unsettled.map((task) => (
          <DownloadRow
            key={task.id}
            task={task}
            queueLabel={queueLabels.get(task.id)}
            canPrioritize={isQueued(task) && task.id !== queued[0]?.id}
            confirming={confirm?.id === task.id ? confirm.action : null}
            {...controls}
          />
        ))}
      </RowList>
    </Section>
  );
});

export function ManagerTab() {
  const {
    data: selectedTasks = EMPTY_MANAGER_TASKS,
    isPending: downloadsLoading,
    error: downloadsError,
    refetch: refetchDownloads,
  } = useDownloadsQuery(selectManagerTasks);
  const {
    pause,
    resume,
    cancel,
    retry,
    prioritize,
    retryFailed,
    removeTask,
    clearCompleted,
    clearCancelled,
  } = useDownloadActions();
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get("status");
  const filter: Filter =
    requested === "failed" ||
    requested === "active" ||
    requested === "completed"
      ? requested
      : "all";
  const setFilter = (next: Filter) => {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.set("tab", "downloads");
        if (next === "all") params.delete("status");
        else params.set("status", next);
        return params;
      },
      { replace: true }
    );
  };

  const [confirm, setConfirm] = React.useState<Confirmation | null>(null);
  const [confirmClear, setConfirmClear] = React.useState(false);
  const [confirmClearCancelled, setConfirmClearCancelled] =
    React.useState(false);
  const [showAllHistory, setShowAllHistory] = React.useState(false);
  const [wantOlder, setWantOlder] = React.useState(false);
  const [comicInfo, setComicInfo] = React.useState<{ path?: string } | null>(
    null
  );

  const { failed, cancelled, liveCompleted, unsettledCount, retryingCount } =
    selectedTasks;
  const attention = React.useMemo(
    () => failed.toSorted((a, b) => b.id - a.id),
    [failed]
  );
  const cancelledTasks = React.useMemo(
    () => cancelled.toSorted((a, b) => b.id - a.id),
    [cancelled]
  );

  // Every completed gallery (also powers Discover's Downloaded badges): its length is the true history size.
  const completedIndex = useQuery({
    queryKey: queryKeys.downloadsCompleted(),
    queryFn: downloadsCompleted,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const completedTotal = Math.max(
    completedIndex.data?.length ?? 0,
    liveCompleted.length
  );
  const older = useInfiniteQuery({
    queryKey: queryKeys.downloadsHistory(),
    queryFn: ({ pageParam, signal }) =>
      downloadHistory(pageParam, HISTORY_PAGE, { signal }),
    initialPageParam: liveCompleted.length,
    getNextPageParam: (last, _pages, lastParam) =>
      lastParam + last.items.length < last.total && last.items.length > 0
        ? lastParam + last.items.length
        : undefined,
    enabled: wantOlder,
  });
  const completed = React.useMemo(() => {
    const byId = new Map(liveCompleted.map((task) => [task.id, task]));
    for (const page of older.data?.pages ?? [])
      for (const task of page.items)
        if (!byId.has(task.id) && task.state.type === "completed")
          byId.set(task.id, task);
    return sortByFinished([...byId.values()]);
  }, [liveCompleted, older.data]);

  const fullHistory = filter === "completed" || showAllHistory;
  const shownCompleted = React.useMemo(
    () => (fullHistory ? completed : completed.slice(0, HISTORY_PREVIEW)),
    [fullHistory, completed]
  );
  const moreToLoad = fullHistory && completed.length < completedTotal;

  const queueMotionRef = useDownloaderTransitions(
    `${filter}:${fullHistory}:${selectedTasks.motionKey}`
  );

  const act = React.useCallback(
    (id: number, a: RowAction) => {
      if (a === "pause") pause(id);
      else if (a === "resume") resume(id);
      else if (a === "cancel") cancel(id);
      else if (a === "prioritize") prioritize(id);
      else retry(id);
    },
    [pause, resume, cancel, retry, prioritize]
  );
  const request = React.useCallback((id: number, action: Confirmable) => {
    setConfirmClear(false);
    setConfirmClearCancelled(false);
    setConfirm({ id, action });
  }, []);
  const keep = React.useCallback(() => setConfirm(null), []);
  const confirmAction = React.useCallback(
    (id: number, action: Confirmable) => {
      setConfirm(null);
      if (action === "cancel") cancel(id);
      else removeTask(id);
    },
    [cancel, removeTask]
  );
  const openComicInfo = React.useCallback(
    (path: string) => setComicInfo({ path }),
    []
  );

  const controls = React.useMemo<RowControls>(
    () => ({
      onAction: act,
      onRequest: request,
      onKeep: keep,
      onConfirm: confirmAction,
      onEditComicInfo: openComicInfo,
    }),
    [act, request, keep, confirmAction, openComicInfo]
  );

  const filters = [
    {
      id: "all" as const,
      label: "All",
      count: selectedTasks.count - liveCompleted.length + completedTotal,
    },
    { id: "active" as const, label: "Active", count: unsettledCount },
    {
      id: "failed" as const,
      label: "Failed",
      count: attention.length,
      alert: attention.length > 0,
    },
    { id: "completed" as const, label: "Completed", count: completedTotal },
  ];
  const statusText = `${unsettledCount} active, ${attention.length} failed, ${completedTotal} completed`;
  const filterEmpty =
    (filter === "failed" && attention.length === 0) ||
    (filter === "active" && unsettledCount === 0) ||
    (filter === "completed" && completedTotal === 0);

  return (
    <>
      <div ref={queueMotionRef} className="flex min-w-0 flex-col gap-6">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <span aria-hidden="true" className="text-sm font-medium text-muted">
            Show
          </span>
          <SegmentedControl
            items={filters}
            value={filter}
            onChange={setFilter}
            label="Show downloads"
            className="max-w-full"
            itemClassName={cn(
              "min-h-9 px-2.5 text-xs sm:px-3 sm:text-sm",
              touch
            )}
          />
          <span role="status" className="sr-only">
            {downloadsLoading ? "" : statusText}
          </span>
        </div>

        {downloadsError ? (
          <ErrorState
            title="Could not load downloads"
            description={downloadsError.message}
            onRetry={() => void refetchDownloads()}
          />
        ) : downloadsLoading ? (
          <div
            role="status"
            aria-label="Loading downloads"
            className="flex flex-col gap-2"
          >
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
            <span className="sr-only">Loading downloads…</span>
          </div>
        ) : selectedTasks.count === 0 && completedTotal === 0 ? (
          <EmptyState
            icon={<DownloadIcon className="h-8 w-8" />}
            title="No downloads yet"
            description="Choose Download on any gallery in Search, For you or Following to queue it here. Set the output folder in Settings first."
          />
        ) : filterEmpty ? (
          <EmptyState
            icon={
              filter === "failed" ? (
                <CheckCircle2 className="h-8 w-8" />
              ) : (
                <DownloadIcon className="h-8 w-8" />
              )
            }
            title={
              filter === "failed"
                ? "No failed downloads"
                : filter === "active"
                  ? "Nothing downloading"
                  : "No completed downloads"
            }
            description={
              filter === "failed" && retryingCount > 0
                ? `${retryingCount === 1 ? "One download is" : `${retryingCount} downloads are`} retrying automatically under Active.`
                : "Choose All to see the rest of your queue and history."
            }
          />
        ) : (
          <>
            {(filter === "all" || filter === "failed") &&
              attention.length > 0 && (
                <Section
                  id="downloads-attention"
                  title="Needs attention"
                  count={attention.length}
                  countTone="danger"
                  description="These stopped and need you. Fix the cause, then retry."
                  actions={
                    attention.length > 1 && (
                      <Button
                        size="sm"
                        variant="outline"
                        className={touch}
                        onClick={() => retryFailed()}
                      >
                        <RotateCcw className="h-4 w-4" /> Retry all{" "}
                        {attention.length}
                      </Button>
                    )
                  }
                >
                  <HistoryRows
                    tasks={attention}
                    pinnedId={confirm?.action === "remove" ? confirm.id : null}
                    controls={controls}
                  />
                </Section>
              )}

            {(filter === "all" || filter === "active") &&
              unsettledCount > 0 && (
                <ActiveSection
                  confirm={confirm?.action === "cancel" ? confirm : null}
                  controls={controls}
                />
              )}

            {(filter === "all" || filter === "completed") &&
              completedTotal > 0 && (
                <Section
                  id="downloads-completed"
                  title="Completed"
                  count={completedTotal}
                  description="Newest first."
                  actions={
                    !confirmClear && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className={touch}
                        onClick={() => {
                          setConfirm(null);
                          setConfirmClearCancelled(false);
                          setConfirmClear(true);
                        }}
                      >
                        <Trash2 className="h-4 w-4" /> Clear completed
                      </Button>
                    )
                  }
                >
                  {confirmClear && (
                    <InlineConfirm
                      label="Confirm clearing completed downloads"
                      keepLabel="Keep history"
                      confirmLabel="Clear completed"
                      icon={<Trash2 className="h-4 w-4" />}
                      onKeep={() => setConfirmClear(false)}
                      onConfirm={() => {
                        clearCompleted();
                        setConfirmClear(false);
                      }}
                      controlClassName={touch}
                    >
                      <span className="font-semibold">
                        Clear{" "}
                        {completedTotal === 1
                          ? "the completed download"
                          : `all ${completedTotal} completed downloads`}{" "}
                        from history?
                      </span>{" "}
                      Files stay on disk and in Kavita. Discover may stop
                      marking these galleries as downloaded.
                    </InlineConfirm>
                  )}
                  <HistoryRows
                    tasks={shownCompleted}
                    pinnedId={confirm?.action === "remove" ? confirm.id : null}
                    controls={controls}
                  />
                  {(filter === "all" && completed.length > HISTORY_PREVIEW) ||
                  moreToLoad ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {filter === "all" &&
                        completed.length > HISTORY_PREVIEW && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className={touch}
                            onClick={() => setShowAllHistory((value) => !value)}
                          >
                            {showAllHistory
                              ? "Show fewer"
                              : `Show all ${completedTotal}`}
                          </Button>
                        )}
                      {moreToLoad && (
                        <Button
                          size="sm"
                          variant="outline"
                          className={touch}
                          disabled={older.isFetching}
                          onClick={() => {
                            if (!wantOlder) setWantOlder(true);
                            else void older.fetchNextPage();
                          }}
                        >
                          {older.isFetching && <Spinner />} Load older downloads
                          ({completedTotal - completed.length} more)
                        </Button>
                      )}
                      {older.isError && (
                        <span className="text-xs text-danger">
                          Could not load older downloads. Try again.
                        </span>
                      )}
                    </div>
                  ) : null}
                </Section>
              )}

            {filter === "all" && cancelledTasks.length > 0 && (
              <Section
                id="downloads-cancelled"
                title="Cancelled"
                count={cancelledTasks.length}
                description="You stopped these. Saved pages are kept until you remove them."
                actions={
                  !confirmClearCancelled && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className={touch}
                      onClick={() => {
                        setConfirm(null);
                        setConfirmClear(false);
                        setConfirmClearCancelled(true);
                      }}
                    >
                      <Trash2 className="h-4 w-4" /> Clear cancelled
                    </Button>
                  )
                }
              >
                {confirmClearCancelled && (
                  <InlineConfirm
                    label="Confirm clearing cancelled downloads"
                    keepLabel="Keep"
                    confirmLabel="Clear cancelled"
                    icon={<Trash2 className="h-4 w-4" />}
                    onKeep={() => setConfirmClearCancelled(false)}
                    onConfirm={() => {
                      clearCancelled();
                      setConfirmClearCancelled(false);
                    }}
                    controlClassName={touch}
                  >
                    <span className="font-semibold">
                      Clear{" "}
                      {cancelledTasks.length === 1
                        ? "the cancelled download"
                        : `all ${cancelledTasks.length} cancelled downloads`}
                      ?
                    </span>{" "}
                    Any partly downloaded pages are deleted. Nothing in your
                    library changes.
                  </InlineConfirm>
                )}
                <HistoryRows
                  tasks={cancelledTasks}
                  pinnedId={confirm?.action === "remove" ? confirm.id : null}
                  controls={controls}
                />
              </Section>
            )}
          </>
        )}
      </div>
      {comicInfo && (
        <React.Suspense fallback={null}>
          <ComicInfoModal
            initialPath={comicInfo.path}
            onClose={() => setComicInfo(null)}
          />
        </React.Suspense>
      )}
    </>
  );
}
