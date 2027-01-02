import type {
  JobType,
  JobPayloads,
} from "../../../../server/src/contracts/jobs";
import type {
  DismissJobReply,
  DismissedCountReply,
  IdReply,
  Job,
  JobDetailReply,
  OkReply,
  RemovedCountReply,
  RetryJobReply,
} from "../../../../server/src/contracts/replies";
import type {
  UndoApproval,
  TaskUndoPage,
} from "../../../../server/src/contracts/taskUndo";
import { type GetRequestOptions, requestGet, send } from "./core";

export type { Job, JobLog } from "../../../../server/src/contracts/replies";

/** Whether a Task is still queued or running: it has not settled. */
export function isActive(job: Pick<Job, "status"> | null | undefined): boolean {
  return job?.status === "running" || job?.status === "queued";
}

export const enqueue = <T extends JobType>(
  type: T,
  payload: JobPayloads[NoInfer<T>]
) => send<IdReply>("POST", "/jobs", { type, ...payload });

export const jobs = (options?: GetRequestOptions) =>
  requestGet<Job[]>("/jobs", options);

/** A Task and its logs; with `afterLogId`, only the log lines newer than it. */
export const job = (
  id: number,
  { afterLogId, ...options }: GetRequestOptions & { afterLogId?: number } = {}
) =>
  requestGet<JobDetailReply>(
    afterLogId === undefined
      ? `/jobs/${id}`
      : `/jobs/${id}?afterLogId=${afterLogId}`,
    options
  );

export const cancelJob = (id: number) =>
  send<OkReply>("POST", `/jobs/${id}/cancel`);

export const retryJob = (id: number) =>
  send<RetryJobReply>("POST", `/jobs/${id}/retry`);

export const dismissJob = (id: number) =>
  send<DismissJobReply>("POST", `/jobs/${id}/dismiss`);

export const dismissAllJobs = () =>
  send<DismissedCountReply>("POST", "/jobs/dismiss");

export const undismissJob = (id: number) =>
  send<OkReply>("DELETE", `/jobs/${id}/dismiss`);

export const removeFailedJob = (id: number) =>
  send<RemovedCountReply>("DELETE", `/jobs/${id}`);

export const clearFailedJobs = () =>
  send<RemovedCountReply>("DELETE", "/jobs/failed");

export const taskUndoPreview = (
  id: number,
  after: number,
  signal: AbortSignal
) =>
  requestGet<TaskUndoPage>(`/jobs/${id}/undo-preview?after=${after}`, {
    signal,
    timeoutMs: 120_000,
  });

export const undoTask = (id: number, approval: UndoApproval) =>
  send<IdReply>("POST", `/jobs/${id}/undo`, approval);
