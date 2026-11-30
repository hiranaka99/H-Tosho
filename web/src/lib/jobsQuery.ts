import type {
  MutationKey,
  Query,
  QueryClient,
  UseMutationOptions,
} from "@tanstack/react-query";
import type { Job, JobLog } from "./api";
import { toast } from "./toast";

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

type JobDetails = { job: Job; logs: JobLog[] };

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
  qc.getQueryData<Job[]>(["jobs"])?.forEach(remember);
  for (const id of ids) {
    const details = qc.getQueryData<JobDetails>(["job", id]);
    if (details) remember(details.job);
  }

  const apply = (changes: (id: number) => Partial<Job> | undefined) => {
    qc.setQueryData<Job[]>(["jobs"], (jobs) =>
      jobs?.map((job) => {
        const change = changes(job.id);
        return change ? { ...job, ...change } : job;
      })
    );
    for (const id of ids) {
      const change = changes(id);
      if (!change) continue;
      qc.setQueryData<JobDetails>(["job", id], (details) =>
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
        qc.cancelQueries({ queryKey: ["jobs"] }),
        qc.cancelQueries({ queryKey: ["job"] }),
      ]);
      const ids = targets(variables, qc.getQueryData<Job[]>(["jobs"]) ?? []);
      return { rollback: patchJobCaches(qc, ids, patch()) };
    },
    onSuccess: (result, variables) => onSuccess?.(result, variables),
    onError: (error, _variables, context) => {
      context?.rollback();
      toast({ tone: "danger", title: errorTitle, description: error.message });
    },
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ["jobs"] }),
        qc.invalidateQueries({ queryKey: ["job"] }),
      ]),
  };
}
