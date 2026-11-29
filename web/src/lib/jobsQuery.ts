import type { Query, QueryClient } from "@tanstack/react-query";
import type { Job, JobLog } from "./api";

/**
 * Poll cadence for ['jobs']: fast while anything is queued/running, slow when idle.
 *
 * Every observer with a `refetchInterval` runs its own timer, so two observers
 * on this key poll twice. SidebarStatus (always mounted) owns this interval;
 * other observers (Tasks page, Libraries) read the same cache without one.
 */
export function jobsPollInterval(query: Query<Job[], Error, Job[]>): number {
  return query.state.data?.some(
    (j) => j.status === "running" || j.status === "queued"
  )
    ? 2500
    : 15_000;
}

/**
 * Apply a local change to one task in both the list (`['jobs']`) and its
 * details (`['job', id]`), so the Tasks page and sidebar update before the
 * next poll. Returns a function that puts both caches back.
 */
export function patchJobCaches(
  qc: QueryClient,
  id: number,
  patch: Partial<Job>
): () => void {
  const listKey = ["jobs"];
  const detailKey = ["job", id];
  const previousList = qc.getQueryData<Job[]>(listKey);
  const previousDetail = qc.getQueryData<{ job: Job; logs: JobLog[] }>(
    detailKey
  );
  qc.setQueryData<Job[]>(listKey, (jobs) =>
    jobs?.map((job) => (job.id === id ? { ...job, ...patch } : job))
  );
  qc.setQueryData<{ job: Job; logs: JobLog[] }>(detailKey, (details) =>
    details ? { ...details, job: { ...details.job, ...patch } } : details
  );
  return () => {
    qc.setQueryData(listKey, previousList);
    qc.setQueryData(detailKey, previousDetail);
  };
}
