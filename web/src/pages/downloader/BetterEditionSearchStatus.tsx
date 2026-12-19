import { memo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { newFindsLabel } from "../../../../server/src/contracts/betterEditionSearch";
import { readBetterEditionSearchProgress } from "../../../../server/src/contracts/betterEditionSearchProgress";
import { hasWarnings } from "../../../../server/src/contracts/jobAttention";
import { jobs as fetchJobs, type Job } from "../../lib/api/jobs";
import { queryKeys } from "../../lib/queryKeys";
import { isActive } from "../../lib/jobStatus";
import { cn, timeAgo, toIsoUtc } from "../../lib/utils";
import { BetterEditionSearchLanes } from "../../components/BetterEditionSearchLanes";
import { DATE_TIME_FMT } from "./FollowingCheckStatus";

// The jobs list is newest first and bounded. Keep the one-shot read for an
// older search outside that list, and never regress a settled Task to active.
function latestSearch(jobs: Job[], initial: Job | null): Job | null {
  const live = jobs.find((job) => job.type === "find-better-editions");
  if (!live || (initial && live.id < initial.id)) return initial;
  if (initial?.id === live.id && !isActive(initial)) return initial;
  return live;
}

function useSearchTask<T>(
  initial: Job | null,
  select: (task: Job | null) => T
) {
  // The Settle tracker owns the poll. Only notify this observer when its
  // selection changes, so lane progress never reaches the library controls.
  const { data } = useQuery({
    queryKey: queryKeys.jobs(),
    queryFn: fetchJobs,
    enabled: false,
    select: (jobs) => select(latestSearch(jobs, initial)),
  });
  return data === undefined ? select(initial) : data;
}

export function useSearchState(initial: Job | null) {
  return useSearchTask(initial, (task) =>
    task && isActive(task) ? "searching" : task?.status
  );
}

const linkClass =
  "inline-flex min-h-8 shrink-0 items-center text-primary underline underline-offset-4 max-lg:min-h-11 pointer-coarse:min-h-11";

/** How a settled search ended, in the words the tab shows. */
function outcomeOf(task: Job): string {
  if (task.status === "failed") return "Last search failed";
  if (task.status === "cancelled") return "Last search was cancelled";
  return hasWarnings(task.result)
    ? "Last search completed with warnings"
    : "Last search completed";
}

/**
 * The Better editions tab's line about its search. While the Task is queued or
 * running: its progress per Doujin Provider. Once it has settled: how it ended
 * and how many new finds it stored. Either way it links to the Task.
 *
 * Both come from the Task itself, which keeps its last progress report
 * whichever way it settles, so a reload shows the same and a cancelled or
 * failed search still has its count. They share one status region, which
 * stays in place when the search settles so that the outcome is read out;
 * while the search runs only the line that changed is.
 */
function SearchStatus({ initial }: { initial: Job | null }) {
  const task = useSearchTask(initial, (job) => job);
  if (!task) return null;
  const active = isActive(task);
  const progress = readBetterEditionSearchProgress(task.progressDetail);
  // A search that never reached its lanes stored nothing.
  const newFinds = progress?.newFinds ?? 0;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
      <div
        role="status"
        aria-label="Better Edition Search"
        aria-atomic="false"
        className={cn("flex min-w-0 flex-col gap-2", active && "basis-full")}
      >
        <p aria-atomic="true" className="min-w-0">
          {active ? (
            task.status === "queued" ? (
              "Better Edition Search queued…"
            ) : progress ? (
              `Better Edition Search running · ${newFinds > 0 ? `${newFindsLabel(newFinds)} so far` : "no new finds yet"}`
            ) : (
              "Better Edition Search running · reading your library…"
            )
          ) : (
            <>
              <span
                className={cn(
                  (task.status === "failed" || hasWarnings(task.result)) &&
                    "text-warning"
                )}
              >
                {outcomeOf(task)}
              </span>
              {task.finishedAt && (
                <>
                  {" "}
                  <time
                    dateTime={toIsoUtc(task.finishedAt)}
                    title={DATE_TIME_FMT.format(
                      new Date(toIsoUtc(task.finishedAt))
                    )}
                  >
                    {timeAgo(task.finishedAt)}
                  </time>
                </>
              )}
              {" · "}
              {newFindsLabel(newFinds)}
            </>
          )}
        </p>
        {active && progress && (
          <BetterEditionSearchLanes
            progress={progress}
            active
            className="max-w-xl"
          />
        )}
      </div>
      {active && (
        <p className="min-w-0 text-xs">
          This list refreshes when the search settles.
        </p>
      )}
      <Link className={linkClass} to={`/jobs?job=${task.id}`}>
        View Task
      </Link>
    </div>
  );
}

export const BetterEditionSearchStatus = memo(SearchStatus);
