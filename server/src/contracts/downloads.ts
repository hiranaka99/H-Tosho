import { isDoujinSource, type DoujinSource } from "./doujin.js";
import {
  anyOf,
  arrayOf,
  isBoolean,
  isNumber,
  isOneOf,
  isString,
  literal,
  maybe,
  nullable,
  objectOf,
  oneOf,
  type Guard,
} from "./guards.js";
export const DOWNLOAD_STATUSES = [
  "queued",
  "downloading",
  "completed",
  "failed",
  "paused",
] as const;
export type DownloadStatus = (typeof DOWNLOAD_STATUSES)[number];

export const DOWNLOAD_OUTPUT_FORMATS = ["cbz", "folder"] as const;
export type DownloadOutputFormat = (typeof DOWNLOAD_OUTPUT_FORMATS)[number];

export interface DownloadTask {
  id: number;
  source: DoujinSource;
  galleryId: string;
  /**
   * Provider-resolved canonical gallery URL, frozen at enqueue time.
   * Null for sources without a canonical URL and all pre-existing rows.
   */
  sourceUrl: string | null;
  title: string | null;
  status: DownloadStatus;
  progressCurrent: number;
  progressTotal: number;
  speed: number | null;
  currentFile: string | null;
  /** Total image bytes received so far this run. */
  bytesCurrent: number;
  /** Total image bytes expected for the run (0 until known). */
  bytesTotal: number;
  outputFormat: DownloadOutputFormat;
  outputPath: string | null;
  /** When set, the task writes into this shared folder (series merge) instead of its own per-gallery folder. */
  mergeFolder: string | null;
  /** Manual chapter number written to ComicInfo.Number for merged downloads. */
  chapterNumber: number | null;
  mergeJobId?: number | null;
  /** Queue priority: higher values are claimed first (ties break on id ASC). */
  priority: number;
  phase: "resolving" | "downloading" | "packing" | null;
  errorMessage: string | null;
  errorCode: DownloadErrorCode | null;
  retryAt: string | null;
  retryCount: number;
  attempt: number;
  revision: number;
  state: DownloadState;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Transient failures re-queue themselves this many times before settling as failed. */
export const MAX_AUTO_RETRIES = 3;

/** Where a completed download stands in Kavita, from the import task it queued. */
export type DownloadLibraryState =
  | { state: "importing"; jobId: number }
  | {
      state: "imported";
      jobId: number;
      series: { id: number; name: string }[];
      review: boolean;
    }
  | { state: "failed"; jobId: number; message: string | null };

/** One page of completed download history, newest finish first. */
export interface DownloadHistoryPage {
  items: DownloadTask[];
  total: number;
}

export const DOWNLOAD_ERROR_CODES = [
  "cancelled",
  "network",
  "rate-limit",
  "upstream",
  "access-denied",
  "quota",
  "disk-full",
  "output-missing",
  "permissions",
  "download-failed",
] as const;
export type DownloadErrorCode = (typeof DOWNLOAD_ERROR_CODES)[number];

/** A persisted task status; a value outside the known statuses is corrupt data and throws. */
export function parseDownloadStatus(status: string): DownloadStatus {
  return oneOf(DOWNLOAD_STATUSES, status, "download status");
}

/** A persisted error code; one this build does not know reads as a plain download failure. */
export function storedDownloadErrorCode(
  code: string | null
): DownloadErrorCode | null {
  if (code === null) return null;
  return isOneOf(DOWNLOAD_ERROR_CODES, code) ? code : "download-failed";
}
export type DownloadState =
  | { type: "retry-wait"; retryAt: string; retryCount: number }
  | { type: "cancelled" }
  | { type: "packing" }
  | { type: DownloadStatus };

export function downloadState(task: {
  status: DownloadStatus;
  errorCode: DownloadErrorCode | null;
  retryAt: string | null;
  retryCount: number;
  phase?: string | null;
}): DownloadState {
  if (task.status === "downloading" && task.phase === "packing")
    return { type: "packing" };
  if (task.status === "failed" && task.errorCode === "cancelled")
    return { type: "cancelled" };
  if (task.status === "failed" && task.retryAt)
    return {
      type: "retry-wait",
      retryAt: task.retryAt,
      retryCount: task.retryCount,
    };
  return { type: task.status };
}

const isDownloadState: Guard<DownloadState> = anyOf(
  objectOf({
    type: literal("retry-wait"),
    retryAt: isString,
    retryCount: isNumber,
  }),
  objectOf({ type: literal("cancelled", "packing", ...DOWNLOAD_STATUSES) })
);

export const isDownloadTask: Guard<DownloadTask> = objectOf({
  id: isNumber,
  source: isDoujinSource,
  galleryId: isString,
  sourceUrl: nullable(isString),
  title: nullable(isString),
  status: literal(...DOWNLOAD_STATUSES),
  progressCurrent: isNumber,
  progressTotal: isNumber,
  speed: nullable(isNumber),
  currentFile: nullable(isString),
  bytesCurrent: isNumber,
  bytesTotal: isNumber,
  outputFormat: literal(...DOWNLOAD_OUTPUT_FORMATS),
  outputPath: nullable(isString),
  mergeFolder: nullable(isString),
  chapterNumber: nullable(isNumber),
  mergeJobId: maybe(isNumber),
  priority: isNumber,
  phase: nullable(literal("resolving", "downloading", "packing")),
  errorMessage: nullable(isString),
  errorCode: nullable(literal(...DOWNLOAD_ERROR_CODES)),
  retryAt: nullable(isString),
  retryCount: isNumber,
  attempt: isNumber,
  revision: isNumber,
  state: isDownloadState,
  createdAt: isString,
  startedAt: nullable(isString),
  finishedAt: nullable(isString),
});

export const isDownloadLibraryState: Guard<DownloadLibraryState> = anyOf(
  objectOf({ state: literal("importing"), jobId: isNumber }),
  objectOf({
    state: literal("imported"),
    jobId: isNumber,
    series: arrayOf(objectOf({ id: isNumber, name: isString })),
    review: isBoolean,
  }),
  objectOf({
    state: literal("failed"),
    jobId: isNumber,
    message: nullable(isString),
  })
);

export const isDownloadHistoryPage: Guard<DownloadHistoryPage> = objectOf({
  items: arrayOf(isDownloadTask),
  total: isNumber,
});
