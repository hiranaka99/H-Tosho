import type {
  JobType,
  JobPayloads,
  JobStatus,
} from "../../../../server/src/contracts/jobs";
import {
  type GetRequestOptions,
  type RequestSignalOption,
  request,
  requestGet,
} from "./core";
import { isOk, isIdReply } from "./responses/common";
import {
  isJobList,
  isJobLogList,
  isJobDetailReply,
  isRetryJobReply,
  isDismissJobReply,
  isDismissedCountReply,
  isRemovedCountReply,
} from "./responses/jobs";

export interface Job {
  canPreviewUndo?: boolean;
  id: number;
  type: string;
  payload: Record<string, unknown>;
  context?: {
    /** The affected series, or a sample of them when `seriesCount` is larger. */
    series: { id: number; name: string }[];
    /** How many series the Task affects, sent when `series` is only a sample. */
    seriesCount?: number;
    libraryId?: number;
    libraryName?: string;
  };
  status: JobStatus;
  progressCurrent: number;
  progressTotal: number;
  /**
   * Progress in more detail than the pair above, in a shape the Task's type
   * defines; kept as last reported, whichever way the Task settles.
   */
  progressDetail?: unknown;
  /** Arbitrary JSON summary stored by the job executor (often an object). */
  result: unknown;
  errorMessage: string | null;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  /** When the user dismissed this task from Needs attention (UTC ISO-8601). */
  dismissedAt: string | null;
  recovery?: {
    explanation: string;
    actions: { label: string; href: string }[];
  };
}

export interface JobLog {
  id: number;
  jobId: number;
  level: string;
  message: string;
  createdAt: string;
}

export const enqueue = <T extends JobType>(
  type: T,
  payload: JobPayloads[NoInfer<T>]
) =>
  request(isIdReply, "/jobs", {
    method: "POST",
    body: JSON.stringify({ type, ...payload }),
  });

export const jobs = (options?: RequestSignalOption) =>
  requestGet(isJobList, "/jobs", options);

/** A Task and its logs; with `afterLogId`, only the log lines newer than it. */
export const job = (
  id: number,
  { afterLogId, ...options }: GetRequestOptions & { afterLogId?: number } = {}
) =>
  requestGet(
    isJobDetailReply,
    afterLogId === undefined
      ? `/jobs/${id}`
      : `/jobs/${id}?afterLogId=${afterLogId}`,
    options
  );

export const cancelJob = (id: number) =>
  request(isOk, `/jobs/${id}/cancel`, { method: "POST" });

export const retryJob = (id: number) =>
  request(isRetryJobReply, `/jobs/${id}/retry`, {
    method: "POST",
  });

export const dismissJob = (id: number) =>
  request(isDismissJobReply, `/jobs/${id}/dismiss`, {
    method: "POST",
  });

export const dismissAllJobs = () =>
  request(isDismissedCountReply, "/jobs/dismiss", {
    method: "POST",
  });

/** Restore a dismissed task to Needs attention. */
export const undismissJob = (id: number) =>
  request(isOk, `/jobs/${id}/dismiss`, { method: "DELETE" });

export const removeFailedJob = (id: number) =>
  request(isRemovedCountReply, `/jobs/${id}`, {
    method: "DELETE",
  });

export const clearFailedJobs = () =>
  request(isRemovedCountReply, "/jobs/failed", {
    method: "DELETE",
  });

export const logs = (options?: RequestSignalOption) =>
  requestGet(isJobLogList, "/logs", options);
