import { memo } from "react";
import { Link } from "react-router";
import { newFindsLabel } from "../../../../server/src/contracts/betterEditionSearch";
import { readBetterEditionSearchProgress } from "../../../../server/src/contracts/betterEditionSearchProgress";
import { hasWarnings } from "../../../../server/src/contracts/jobAttention";
import { type Job } from "../../lib/api/jobs";
import { isActive } from "../../lib/jobStatus";
import { cn, timeAgo, toIsoUtc } from "../../lib/utils";
import { BetterEditionSearchLanes } from "../../components/BetterEditionSearchLanes";
import { DATE_TIME_FMT } from "./FollowingCheckStatus";
import { useJobsSelector } from "../../lib/jobsQuery";

/** The queued or running search, else the latest one: the Task list always carries it. */
const latestSearch = (jobs: Job[]): Job | null =>
  jobs.find((job) => job.type === "find-better-editions") ?? null;

/** Where the latest search stands: null when there was none, pending until the Task list is read. */
export const useSearchState = () =>
  useJobsSelector((jobs) => {
    const task = latestSearch(jobs);
    return task && (isActive(task) ? "searching" : task.status);
  });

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
function SearchStatus() {
  const { data: task } = useJobsSelector(latestSearch);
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
