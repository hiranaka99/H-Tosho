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
  JobLog,
  OkReply,
  RemovedCountReply,
  RetryJobReply,
} from "../../../../server/src/contracts/replies";
import {
  type GetRequestOptions,
  type RequestSignalOption,
  request,
  requestGet,
} from "./core";

export type { Job, JobLog } from "../../../../server/src/contracts/replies";

export const enqueue = <T extends JobType>(
  type: T,
  payload: JobPayloads[NoInfer<T>]
) =>
  request<IdReply>("/jobs", {
    method: "POST",
    body: JSON.stringify({ type, ...payload }),
  });

export const jobs = (options?: RequestSignalOption) =>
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
  request<OkReply>(`/jobs/${id}/cancel`, { method: "POST" });

export const retryJob = (id: number) =>
  request<RetryJobReply>(`/jobs/${id}/retry`, {
    method: "POST",
  });

export const dismissJob = (id: number) =>
  request<DismissJobReply>(`/jobs/${id}/dismiss`, {
    method: "POST",
  });

export const dismissAllJobs = () =>
  request<DismissedCountReply>("/jobs/dismiss", {
    method: "POST",
  });

/** Restore a dismissed task to Needs attention. */
export const undismissJob = (id: number) =>
  request<OkReply>(`/jobs/${id}/dismiss`, { method: "DELETE" });

export const removeFailedJob = (id: number) =>
  request<RemovedCountReply>(`/jobs/${id}`, {
    method: "DELETE",
  });

export const clearFailedJobs = () =>
  request<RemovedCountReply>("/jobs/failed", {
    method: "DELETE",
  });

export const logs = (options?: RequestSignalOption) =>
  requestGet<JobLog[]>("/logs", options);
