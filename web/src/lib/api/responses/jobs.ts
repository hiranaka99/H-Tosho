import {
  arrayOf,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  literal,
  maybe,
  nullable,
  objectOf,
  optional,
  type Guard,
  isUnknown,
} from "../../../../../server/src/contracts/guards";
import { JOB_STATUSES } from "../../../../../server/src/contracts/jobStatus";
import type { Job, JobLog } from "../jobs";

export const isJob: Guard<Job> = objectOf({
  id: isNumber,
  canPreviewUndo: optional(isBoolean),
  type: isString,
  payload: isRecord,
  context: optional(
    objectOf({
      series: arrayOf(objectOf({ id: isNumber, name: isString })),
      seriesCount: optional(isNumber),
      libraryId: optional(isNumber),
      libraryName: optional(isString),
    })
  ),
  status: literal(...JOB_STATUSES),
  progressCurrent: isNumber,
  progressTotal: isNumber,
  progressDetail: optional(isUnknown),
  result: isUnknown,
  errorMessage: nullable(isString),
  createdAt: isString,
  startedAt: maybe(isString),
  finishedAt: maybe(isString),
  dismissedAt: nullable(isString),
  recovery: optional(
    objectOf({
      explanation: isString,
      actions: arrayOf(objectOf({ label: isString, href: isString })),
    })
  ),
});

export const isJobLog: Guard<JobLog> = objectOf({
  id: isNumber,
  jobId: isNumber,
  level: isString,
  message: isString,
  createdAt: isString,
});

export const isJobList = arrayOf(isJob);
export const isJobLogList = arrayOf(isJobLog);
export const isJobDetailReply = objectOf({ job: isJob, logs: isJobLogList });
export const isRetryJobReply = objectOf({ ok: isBoolean, id: isNumber });
export const isDismissJobReply = objectOf({
  ok: isBoolean,
  dismissedAt: isString,
});
export const isDismissedCountReply = objectOf({ dismissed: isNumber });
export const isRemovedCountReply = objectOf({ removed: isNumber });
