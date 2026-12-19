import {
  queryOptions,
  skipToken,
  type QueryClient,
} from "@tanstack/react-query";
import { JOB_LOG_LIMIT } from "../../../server/src/contracts/jobs";
import { job as fetchJob, type Job, type JobLog } from "./api/jobs";
import { isActive } from "./jobStatus";
import { QUERY_STALE_TIME, queryKeys } from "./queryKeys";

/** A Task as the inspector shows it: the Task and its retained log lines. */
export type JobDetails = { job: Job; logs: JobLog[] };

const jobDetailLoader = { job: fetchJob };

/**
 * Append a tail reply to the lines already held. Only lines newer than the
 * last one held are added, so an overlapping reply never duplicates a line.
 * Like the server, it keeps only the newest `JOB_LOG_LIMIT` lines.
 */
function appendTail(held: JobLog[], tail: JobLog[]): JobLog[] {
  const lastId = held.at(-1)?.id ?? 0;
  const fresh = tail.filter((log) => log.id > lastId);
  if (!fresh.length) return held;
  return [...held, ...fresh].slice(-JOB_LOG_LIMIT);
}

/**
 * One Task's details, shared by the Tasks inspector and the row prefetch.
 * The first load fetches the full log history; while the held Task is
 * active, each later fetch asks only for lines after the last one held and
 * appends them, so a watched Task never re-downloads its history. A Settled
 * Task keeps the lines it had when it Settled.
 */
export function jobDetailsQuery(
  qc: QueryClient,
  id: number | null,
  listJob?: Job,
  load = jobDetailLoader
) {
  return queryOptions({
    queryKey: queryKeys.job(id),
    queryFn:
      id === null
        ? skipToken
        : async ({ signal }: { signal: AbortSignal }): Promise<JobDetails> => {
            const key = queryKeys.job(id);
            const held = qc.getQueryData<JobDetails>(key);
            const tailing = held?.job.id === id && isActive(held.job);
            const afterLogId = tailing
              ? (held.logs.at(-1)?.id ?? 0)
              : undefined;
            const reply = await load.job(id, { signal, afterLogId });
            if (afterLogId === undefined) return reply;
            // Read the cache again: an optimistic patch may have landed meanwhile.
            const current = qc.getQueryData<JobDetails>(key) ?? held;
            return {
              job: reply.job,
              logs: appendTail(current?.logs ?? [], reply.logs),
            };
          },
    staleTime: (query) => {
      const job = query.state.data?.job ?? listJob;
      return job && !isActive(job) ? QUERY_STALE_TIME.CONFIG : 0;
    },
  });
}

/** How often the inspector polls an active Task, and how long a prefetch of one stays good. */
export const ACTIVE_JOB_POLL_MS = 1500;

/**
 * Warm a Task's details when its row is hovered or focused, so opening it
 * shows the inspector at once. A no-op while the cached entry is fresh; an
 * active Task counts as fresh for one poll interval.
 */
export function prefetchJobDetails(
  qc: QueryClient,
  job: Job,
  load = jobDetailLoader
): Promise<void> {
  return qc.prefetchQuery({
    ...jobDetailsQuery(qc, job.id, job, load),
    staleTime: (query) => {
      const current = query.state.data?.job ?? job;
      return isActive(current) ? ACTIVE_JOB_POLL_MS : QUERY_STALE_TIME.CONFIG;
    },
  });
}
