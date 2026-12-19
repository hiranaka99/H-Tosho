import * as React from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { jobs, type Job } from "../../lib/api/jobs";
import type { SeriesRow } from "../../lib/api/libraries";
import { Button, ProgressBar, Spinner } from "../../components/ui";
import { queryKeys } from "../../lib/queryKeys";
import { cn, jobLabel } from "../../lib/utils";
import { useTaskFresh } from "../../lib/SettleTrackerContext";
import { isActive } from "../../lib/jobStatus";
import { rowBucket, type LibraryStatusFilter } from "../../lib/libraryShelf";

/** A Task queued from the Libraries page, before the Task list reports it. */
export interface QueuedLibraryJob {
  id: number;
  type: string;
  libraryId: number;
}

/** Which books were waiting when a match run was queued, so its result can be summarised. */
export interface MatchBaseline {
  jobId: number;
  ids: ReadonlySet<number>;
}

export interface LibraryActivityProps {
  /** The library whose shelf is open. */
  libraryId: number | null;
  /** The series on that shelf: Tasks naming one of them belong to it. */
  shelfIds: ShelfIds;
  rows: readonly SeriesRow[];
  threshold: number;
  lastQueuedJob: QueuedLibraryJob | null;
  matchBaseline: MatchBaseline | null;
  onShowFilter: (status: LibraryStatusFilter) => void;
  /** The books a settled match run changed, while they flash; empty after. */
  onFlash: (ids: ReadonlySet<number>) => void;
}

/** Which series are on the shelf: a set of ids, or the shelf index keyed by id. */
type ShelfIds = Pick<ReadonlySet<number>, "has">;

type Activity = Pick<
  Job,
  "id" | "type" | "payload" | "status" | "progressCurrent" | "progressTotal"
>;

/** How a match run left the books that were waiting when it was queued. */
interface MatchOutcome {
  total: number;
  matched: number;
  review: number;
  failed: number;
  unmatched: number;
  /** The waiting books it matched, sent to review or failed. */
  changed: number[];
}

const EMPTY_JOBS: Job[] = [];
const NO_FLASH: ReadonlySet<number> = new Set();
/** How long changed cards stay highlighted, matching the card animation. */
const FLASH_MS = 2600;

function matchOutcome(
  rows: readonly SeriesRow[],
  baseline: MatchBaseline,
  threshold: number
): MatchOutcome {
  const outcome: MatchOutcome = {
    total: baseline.ids.size,
    matched: 0,
    review: 0,
    failed: 0,
    unmatched: 0,
    changed: [],
  };
  for (const row of rows) {
    if (!baseline.ids.has(row.id)) continue;
    const bucket = rowBucket(row, threshold);
    if (bucket === "matched") outcome.matched++;
    else if (bucket === "review") outcome.review++;
    else if (bucket === "failed") outcome.failed++;
    else outcome.unmatched++;
    if (bucket !== "unmatched") outcome.changed.push(row.id);
  }
  return outcome;
}

function outcomeSummary(outcome: MatchOutcome): string {
  if (outcome.total === 0) return " · nothing was waiting to match";
  const parts = [
    outcome.matched && `${outcome.matched} matched`,
    outcome.review && `${outcome.review} need review`,
    outcome.failed && `${outcome.failed} failed`,
    outcome.unmatched && `${outcome.unmatched} still unmatched`,
  ];
  return ` · ${parts.filter(Boolean).join(", ")}`;
}

const statusLabel = (status: string) =>
  status === "running"
    ? "In progress"
    : status.charAt(0).toUpperCase() + status.slice(1);

/**
 * This shelf's Tasks, read from the Task list poll. React Query structurally
 * shares the selection, so polls that change nothing here (other libraries'
 * progress) don't re-render.
 */
function useShelfTasks(
  libraryId: number | null,
  shelfIds: ShelfIds,
  lastQueuedJob: QueuedLibraryJob | null
) {
  const lastQueuedJobId =
    lastQueuedJob?.libraryId === libraryId ? lastQueuedJob.id : null;
  const select = React.useCallback(
    (all: Job[]) => ({
      libraryJobs: all.filter(
        (job) =>
          job.payload.libraryId === libraryId ||
          (typeof job.payload.seriesId === "number" &&
            shelfIds.has(job.payload.seriesId))
      ),
      lastJob:
        lastQueuedJobId === null
          ? undefined
          : all.find((job) => job.id === lastQueuedJobId),
    }),
    [libraryId, shelfIds, lastQueuedJobId]
  );
  const data = useQuery({
    queryKey: queryKeys.jobs(),
    queryFn: jobs,
    enabled: false,
    select,
  }).data;
  const running = (data?.libraryJobs ?? EMPTY_JOBS).filter((job) =>
    isActive(job)
  );
  const lastJob = data?.lastJob;
  // Until the Task list reports a Task queued here, it shows as queued.
  const queued: Activity | null =
    lastQueuedJob !== null && lastQueuedJobId !== null
      ? {
          ...lastQueuedJob,
          payload: { libraryId },
          status: "queued",
          progressCurrent: 0,
          progressTotal: 0,
        }
      : null;
  const activity: Activity | null = running[0] ?? lastJob ?? queued;
  return { activity, activeCount: running.length, lastJob };
}

/**
 * The outcome of the last match run queued here, once the Settle tracker has
 * refetched the shelf after the run settled (the shelf only polls while a
 * Task runs).
 */
function useMatchOutcome(
  lastJob: Job | undefined,
  baseline: MatchBaseline | null,
  rows: readonly SeriesRow[],
  threshold: number
): MatchOutcome | null {
  const fresh = useTaskFresh(lastJob?.id);
  const settled =
    lastJob?.status === "completed" && fresh && baseline?.jobId === lastJob.id;
  return React.useMemo(
    () =>
      settled && baseline ? matchOutcome(rows, baseline, threshold) : null,
    [settled, baseline, rows, threshold]
  );
}

/** Books the settled match run changed flash once, for a moment. */
function useChangedFlash(
  jobId: number | undefined,
  outcome: MatchOutcome | null,
  onFlash: (ids: ReadonlySet<number>) => void
) {
  const [flashDoneJob, setFlashDoneJob] = React.useState<number | null>(null);
  const flashJobId =
    jobId !== undefined &&
    outcome !== null &&
    outcome.changed.length > 0 &&
    jobId !== flashDoneJob
      ? jobId
      : null;
  const changed = flashJobId === null ? null : outcome?.changed;
  React.useEffect(() => {
    if (!changed) return undefined;
    onFlash(new Set(changed));
    return () => onFlash(NO_FLASH);
  }, [changed, onFlash]);
  React.useEffect(() => {
    if (flashJobId === null) return undefined;
    const timer = window.setTimeout(
      () => setFlashDoneJob(flashJobId),
      FLASH_MS
    );
    return () => window.clearTimeout(timer);
  }, [flashJobId]);
}

/**
 * The shelf's activity banner: the library's running Task and the outcome of
 * the last one queued here. It alone follows the Task list poll, so progress
 * ticks re-render the banner and never the shelf or an open dialog.
 */
export const LibraryActivity = React.memo(function LibraryActivity({
  libraryId,
  shelfIds,
  rows,
  threshold,
  lastQueuedJob,
  matchBaseline,
  onShowFilter,
  onFlash,
}: LibraryActivityProps) {
  const [dismissedJob, setDismissedJob] = React.useState<number | null>(null);
  const { activity, activeCount, lastJob } = useShelfTasks(
    libraryId,
    shelfIds,
    lastQueuedJob
  );
  const outcome = useMatchOutcome(lastJob, matchBaseline, rows, threshold);
  useChangedFlash(lastJob?.id, outcome, onFlash);

  if (!activity || (!isActive(activity) && activity.id === dismissedJob))
    return null;
  return (
    <div
      aria-label="Library activity"
      role="region"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-surface-2/50 px-3 py-3 sm:px-4"
    >
      <div className="min-w-0 flex-1 basis-60">
        <ActivityStatus activity={activity} outcome={outcome} />
        {activeCount > 1 && (
          <p className="mt-1 text-xs text-muted">
            {activeCount} active tasks for this library
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {outcome && outcome.review > 0 && (
          <Button
            size="sm"
            className="max-lg:min-h-11 pointer-coarse:min-h-11"
            onClick={() => onShowFilter("review")}
          >
            Review {outcome.review}
          </Button>
        )}
        {outcome && outcome.failed > 0 && (
          <Button
            size="sm"
            variant="outline"
            className="max-lg:min-h-11 pointer-coarse:min-h-11"
            onClick={() => onShowFilter("failed")}
          >
            Show {outcome.failed} failed
          </Button>
        )}
        <Button
          asChild
          size="sm"
          variant="outline"
          className="max-lg:min-h-11 pointer-coarse:min-h-11"
        >
          <Link
            to={
              activeCount > 1
                ? "/jobs?filter=active"
                : `/jobs?job=${activity.id}`
            }
          >
            {activeCount > 1 ? "View tasks" : "View task"}
          </Link>
        </Button>
        {!isActive(activity) && (
          <Button
            size="icon"
            variant="ghost"
            className="max-lg:h-11 max-lg:w-11 pointer-coarse:h-11 pointer-coarse:w-11"
            aria-label="Dismiss task result"
            onClick={() => setDismissedJob(activity.id)}
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>
    </div>
  );
});

function ActivityStatus({
  activity,
  outcome,
}: {
  activity: Activity;
  outcome: MatchOutcome | null;
}) {
  const running = activity.status === "running";
  return (
    <>
      <p
        role="status"
        className={cn(
          "flex items-center gap-2 text-sm font-medium",
          activity.status === "failed"
            ? "text-danger"
            : activity.status === "completed"
              ? "text-success"
              : "text-foreground"
        )}
      >
        {running && <Spinner />}
        <span>
          {jobLabel(activity.type, activity.payload)} ·{" "}
          {statusLabel(activity.status)}
          {outcome && outcomeSummary(outcome)}
        </span>
      </p>
      {running && activity.progressTotal > 0 && (
        <div className="mt-2 flex items-center gap-2">
          <ProgressBar
            label="Library task progress"
            value={activity.progressCurrent}
            max={activity.progressTotal}
            className="max-w-xs"
          />
          <span className="shrink-0 text-xs tabular-nums text-muted">
            {activity.progressCurrent}/{activity.progressTotal}
          </span>
        </div>
      )}
    </>
  );
}
