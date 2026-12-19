import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type Job } from "../../lib/api";
import { queryKeys } from "../../lib/queryKeys";
import type { JobType } from "../../../../server/src/contracts/jobs";
import { liveTask } from "./helpers";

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
  const { data } = useQuery({
    queryKey: queryKeys.jobs(),
    queryFn: api.jobs,
    // Polled by the Settle tracker: an interval here would add its own timer.
    enabled: false,
    select,
  });
  return data !== undefined ? data : (known ?? null);
}
