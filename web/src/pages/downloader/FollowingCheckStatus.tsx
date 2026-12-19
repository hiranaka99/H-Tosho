import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { RefreshCw } from "lucide-react";
import { checkWatchedSearches } from "../../lib/api/following";
import { jobs as fetchJobs, type Job } from "../../lib/api/jobs";
import { isActive } from "../../lib/jobStatus";
import { cn, timeAgo } from "../../lib/utils";
import { toast } from "../../lib/toast";
import { Button } from "../../components/ui";
import type { WatchedSearchSummary } from "../../../../server/src/contracts/following";
import { readField } from "../../../../server/src/contracts/guards";
import { queryKeys } from "../../lib/queryKeys";

export const DATE_TIME_FMT = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
  timeStyle: "medium",
});
export const TIME_SHORT_FMT = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

/** The soonest automatic check across active watches, or null when none is
 *  scheduled. Watches waiting for an E-Hentai account have no next check. */
export function nextScheduledCheck(
  watches: WatchedSearchSummary[]
): string | null {
  return watches.reduce<string | null>(
    (soonest, watch) =>
      !watch.pausedAt &&
      !watch.needsAccount &&
      watch.effectiveIntervalMinutes > 0 &&
      watch.nextCheckAt &&
      (!soonest || watch.nextCheckAt < soonest)
        ? watch.nextCheckAt
        : soonest,
    null
  );
}

/** The check Task the status line follows: the one queued or running, else the latest. */
export function latestCheckTask(jobs: readonly Job[]): Job | null {
  const checks = jobs.filter((job) => job.type === "check-watched-searches");
  return (
    checks.find(isActive) ?? checks.toSorted((a, b) => b.id - a.id)[0] ?? null
  );
}

export const formatCheckTime = (iso: string) =>
  TIME_SHORT_FMT.format(new Date(iso));

/**
 * One line above the inbox answers "is this working?": when watches last ran,
 * when they run next, and a manual check. Upkeep stays in the side sheet.
 */
export function FollowingCheckStatus({
  watches,
}: {
  watches: WatchedSearchSummary[];
}) {
  const qc = useQueryClient();
  const [checking, setChecking] = React.useState(false);
  const jobsQuery = useQuery({
    queryKey: queryKeys.jobs(),
    queryFn: fetchJobs,
    enabled: false,
    // Polled by the Settle tracker, fast while a check runs, and the tracker
    // refreshes the feed and watch list once the check settles: an interval
    // or a refresh here would only repeat its work.
    select: latestCheckTask,
  });
  const checkJob = jobsQuery.data ?? null;
  const checkActive = checking || (checkJob !== null && isActive(checkJob));
  async function checkNow() {
    if (checkActive) return;
    setChecking(true);
    try {
      await checkWatchedSearches();
      // The Task list then shows the queued check, and the tracker polls it.
      await qc.invalidateQueries({ queryKey: queryKeys.jobs() });
    } catch (e) {
      toast({
        tone: "danger",
        title: "Could not queue check",
        description: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setChecking(false);
    }
  }
  const jobFinished =
    checkJob?.status === "completed" && checkJob.finishedAt
      ? new Date(checkJob.finishedAt).toISOString()
      : null;
  const lastChecked = watches.reduce<string | null>(
    (latest, watch) =>
      watch.lastCheckedAt && (!latest || watch.lastCheckedAt > latest)
        ? watch.lastCheckedAt
        : latest,
    jobFinished
  );
  const nextCheck = nextScheduledCheck(watches);
  const activeWatches = watches.filter(
    (watch) => watch.pausedAt === null
  ).length;
  const newGalleries = readField(checkJob?.result, "newGalleries");
  const summary =
    typeof newGalleries === "number" ? { newGalleries } : undefined;
  const failedWatches = watches.filter((watch) => watch.lastError).length;
  const warn =
    !checkActive && (checkJob?.status === "failed" || failedWatches > 0);
  let primary: React.ReactNode;
  if (checkActive)
    primary =
      checkJob?.status === "running"
        ? `Checking ${checkJob.progressCurrent} of ${checkJob.progressTotal} watches…`
        : "Check queued…";
  else if (checkJob?.status === "failed") primary = "Last check failed";
  else if (lastChecked)
    primary = (
      <>
        Checked{" "}
        <time
          dateTime={lastChecked}
          title={DATE_TIME_FMT.format(new Date(lastChecked))}
        >
          {timeAgo(lastChecked)}
        </time>
        {checkJob?.status === "completed" && summary?.newGalleries
          ? ` · ${summary.newGalleries} new`
          : ""}
      </>
    );
  else primary = "Not checked yet";
  const secondary = checkActive ? null : nextCheck ? (
    <>
      next{" "}
      <time
        dateTime={nextCheck}
        title={DATE_TIME_FMT.format(new Date(nextCheck))}
      >
        {TIME_SHORT_FMT.format(new Date(nextCheck))}
      </time>
    </>
  ) : activeWatches === 0 ? (
    "all watches paused"
  ) : (
    "automatic checks off"
  );
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
      <p role="status" className="min-w-0">
        <span
          key={`${checkJob?.id}:${checkJob?.status}:${checkActive}`}
          className={cn(
            "watched-check-status inline-block break-words",
            warn && "text-warning"
          )}
        >
          {primary}
          {secondary && <> · {secondary}</>}
          {!checkActive && failedWatches > 0 && checkJob?.status !== "failed"
            ? ` · ${failedWatches} ${failedWatches === 1 ? "watch" : "watches"} failed`
            : ""}
        </span>
      </p>
      {checkJob && !checkActive && (
        <Link
          className="inline-flex min-h-11 items-center text-primary underline underline-offset-4 max-lg:min-h-11 pointer-coarse:min-h-11"
          to={`/jobs?job=${checkJob.id}`}
        >
          View check
        </Link>
      )}
      {jobsQuery.isError && (
        <Button
          size="sm"
          variant="ghost"
          className="h-11"
          onClick={() => void jobsQuery.refetch()}
        >
          Retry status
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="-ml-2 h-11"
        onClick={() => void checkNow()}
        disabled={checkActive || activeWatches === 0 || jobsQuery.isPending}
        title={
          activeWatches === 0
            ? "Resume a watch to check it"
            : "Check active watches once; paused watches are skipped"
        }
      >
        <RefreshCw
          aria-hidden="true"
          className={cn("h-3.5 w-3.5", checkActive && "animate-spin")}
        />{" "}
        Check now
      </Button>
    </div>
  );
}
