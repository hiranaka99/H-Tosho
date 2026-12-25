import {
  useMutationState,
  type MutationKey,
  type QueryClient,
  type UseMutationOptions,
  useQuery,
} from "@tanstack/react-query";
import type { Job, JobLog } from "./api/jobs";
import { toast } from "./toast";
import { queryKeys } from "./queryKeys";
import { jobs } from "./api/jobs";

type JobDetails = { job: Job; logs: JobLog[] };

/**
 * Stopping a Task, from the Tasks page or the sidebar. Both send it under this
 * key, so either one shows a Stop the other started as pending.
 */
export const CANCEL_JOB_KEY = ["jobs", "cancel"] as const;

/**
 * Follows part of the Task list. The
 * Settle tracker owns the first read and the poll (an interval here would add
 * its own timer), and only a changed selection re-renders the caller.
 */
export const useJobsSelector = <Selection>(
  select: (jobs: Job[]) => Selection
) =>
  useQuery({
    queryKey: queryKeys.jobs(),
    queryFn: jobs,
    enabled: false,
    select,
  });

/** Ids of the tasks with a request still in flight for this per-task mutation. */
export function usePendingJobIds(mutationKey: MutationKey): Set<number> {
  const variables = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: (mutation) => mutation.state.variables,
  });
  return new Set(variables.filter((id) => typeof id === "number"));
}

/** Whether this per-task mutation already has a request in flight for the Task. */
export function isJobMutationPending(
  qc: QueryClient,
  mutationKey: MutationKey,
  id: number
): boolean {
  return (
    qc.isMutating({
      mutationKey,
      predicate: (mutation) => mutation.state.variables === id,
    }) > 0
  );
}

/**
 * Apply a local change to some tasks in both the list (`['jobs']`) and their
 * details (`['job', id]`), so the Tasks page and sidebar update before the
 * next poll. Returns a rollback that puts back only those tasks' patched
 * fields, so it never undoes another change made to the caches meanwhile.
 */
export function patchJobCaches(
  qc: QueryClient,
  ids: readonly number[],
  patch: Partial<Job>
): () => void {
  const fields = Object.keys(patch);
  const previous = new Map<number, Partial<Job>>();
  const remember = (job: Job) => {
    if (!ids.includes(job.id) || previous.has(job.id)) return;
    // The patched fields' current values, copied key by key: `patch` names them.
    const before: Partial<Job> = {};
    for (const field of fields)
      Reflect.set(before, field, Reflect.get(job, field));
    previous.set(job.id, before);
  };
  qc.getQueryData<Job[]>(queryKeys.jobs())?.forEach(remember);
  for (const id of ids) {
    const details = qc.getQueryData<JobDetails>(queryKeys.job(id));
    if (details) remember(details.job);
  }

  const apply = (changes: (id: number) => Partial<Job> | undefined) => {
    qc.setQueryData<Job[]>(queryKeys.jobs(), (list) =>
      list?.map((job) => {
        const change = changes(job.id);
        return change ? { ...job, ...change } : job;
      })
    );
    for (const id of ids) {
      const change = changes(id);
      if (!change) continue;
      qc.setQueryData<JobDetails>(queryKeys.job(id), (details) =>
        details ? { ...details, job: { ...details.job, ...change } } : details
      );
    }
  };
  apply((id) => (ids.includes(id) ? patch : undefined));
  return () => apply((id) => previous.get(id));
}

/** The pending state of an optimistic job mutation: how to undo its patch. */
interface OptimisticJobContext {
  rollback: () => void;
}

/**
 * Options for a mutation that changes some tasks optimistically: it patches
 * the target tasks in the caches before the request, rolls back only those
 * tasks if the request fails (with a toast), and refetches either way.
 */
export function optimisticJobMutation<TResult, TVariables>(
  qc: QueryClient,
  {
    mutationKey,
    mutationFn,
    targets,
    patch,
    onSuccess,
    errorTitle,
  }: {
    mutationKey: MutationKey;
    mutationFn: (variables: TVariables) => Promise<TResult>;
    /** Which tasks to patch, read from the list after in-flight fetches are cancelled. */
    targets: (variables: TVariables, jobs: Job[]) => number[];
    patch: () => Partial<Job>;
    onSuccess?: (result: TResult, variables: TVariables) => void;
    errorTitle: string;
  }
): UseMutationOptions<TResult, Error, TVariables, OptimisticJobContext> {
  return {
    mutationKey,
    mutationFn,
    onMutate: async (variables) => {
      await Promise.all([
        qc.cancelQueries({ queryKey: queryKeys.jobs() }),
        qc.cancelQueries({ queryKey: queryKeys.job() }),
      ]);
      const ids = targets(
        variables,
        qc.getQueryData<Job[]>(queryKeys.jobs()) ?? []
      );
      return { rollback: patchJobCaches(qc, ids, patch()) };
    },
    onSuccess: (result, variables) => onSuccess?.(result, variables),
    onError: (error, _variables, context) => {
      context?.rollback();
      toast({ tone: "danger", title: errorTitle, description: error.message });
    },
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.jobs() }),
        qc.invalidateQueries({ queryKey: queryKeys.job() }),
      ]),
  };
}
