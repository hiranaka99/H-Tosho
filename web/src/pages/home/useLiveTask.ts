import * as React from "react";
import { type Job } from "../../lib/api/jobs";
import type { JobType } from "../../../../server/src/contracts/jobs";
import { liveTask } from "./helpers";
import { useJobsSelector } from "../../lib/jobsQuery";

export const SCAN_TYPES: readonly JobType[] = [
  "scan-matchable",
  "scan-downloaded",
];
export const REFRESH_TYPES: readonly JobType[] = ["refresh-matched"];

/**
 * The Task Home shows for one kind of background work: the one its own reply
 * named, followed through the Task list for live progress.
 */
export function useLiveTask(
  types: readonly JobType[],
  known: Job | null | undefined
): Job | null {
  const select = React.useCallback(
    (jobs: Job[]) => liveTask(jobs, types, known),
    [types, known]
  );
  const { data } = useJobsSelector(select);
  return data !== undefined ? data : (known ?? null);
}
