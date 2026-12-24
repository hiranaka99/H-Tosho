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
  optional,
  readField,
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

/** Fields that move on every byte-level SSE tick; nothing else depends on them. */
export const PROGRESS_FIELDS: ReadonlySet<string> = new Set([
  "progressCurrent",
  "progressTotal",
  "speed",
  "currentFile",
  "bytesCurrent",
  "bytesTotal",
  "revision",
]);

function sameState(
  a: DownloadTask["state"] | undefined,
  b: DownloadTask["state"] | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === "retry-wait" && b.type === "retry-wait")
    return a.retryAt === b.retryAt && a.retryCount === b.retryCount;
  return true;
}

/**
 * True when `next` differs from `previous` only in progress counters, so the
 * update can be coalesced. Anything else (status, phase, state, errors, new
 * tasks) is a state change that must reach the UI immediately.
 */
export function isProgressOnlyUpdate(
  previous: DownloadTask | undefined,
  next: DownloadTask
): boolean {
  if (!previous) return false;
  for (const key of Object.keys(next)) {
    if (
      PROGRESS_FIELDS.has(key) ||
      readField(previous, key) === readField(next, key)
    )
      continue;
    if (key === "state" && sameState(previous.state, next.state)) continue;
    return false;
  }
  return true;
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
  | {
      state: "failed";
      jobId: number;
      message: string | null;
      scanPath?: string;
    };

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

/** Prefer a stated HTTP status. A bare code is valid only as the whole message,
 * since gallery IDs and URL segments can also be three digits. */
export function downloadSourceError(
  message: string,
  status?: number
): DownloadErrorCode | null {
  const http =
    status ??
    Number(
      /\bHTTP\s+(\d{3})\b/i.exec(message)?.[1] ??
        /^\s*(\d{3})\s*$/.exec(message)?.[1]
    );
  if (http === 509) return "quota";
  if (http === 401 || http === 403) return "access-denied";
  if (http === 429) return "rate-limit";
  if (http >= 500 && http < 600) return "upstream";
  if (http >= 400 && http < 500)
    return http === 408 ? "network" : "download-failed";
  if (/quota/i.test(message)) return "quota";
  if (/api.?key|unauthorized|forbidden/i.test(message)) return "access-denied";
  if (/rate.?limit|too many requests/i.test(message)) return "rate-limit";
  if (/unavailable|bad gateway/i.test(message)) return "upstream";
  return null;
}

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
/**
 * The Download Phase (see GLOSSARY.md): where a download stands. Every reader
 * uses this and never combines the coarse status, error code and engine phase
 * itself.
 */
export const DOWNLOAD_PHASES = [
  "queued",
  "resolving",
  "downloading",
  "packing",
  "paused",
  "retry-wait",
  "failed",
  "cancelled",
  "completed",
] as const;
export type DownloadPhase = (typeof DOWNLOAD_PHASES)[number];

export type DownloadState =
  | { type: "retry-wait"; retryAt: string; retryCount: number }
  | { type: Exclude<DownloadPhase, "retry-wait"> };

/** A download's Download Phase, derived from its stored fields. */
export function downloadState(task: {
  status: DownloadStatus;
  errorCode: DownloadErrorCode | null;
  retryAt: string | null;
  retryCount: number;
  phase?: string | null;
  /** 0 while the page count is not known yet. */
  progressTotal: number;
}): DownloadState {
  if (task.status === "downloading") {
    if (task.phase === "packing") return { type: "packing" };
    // Until the page count is known no page can be counted, so the gallery
    // is still being resolved whatever phase the engine last reported.
    if (task.phase === "resolving" || task.progressTotal <= 0)
      return { type: "resolving" };
    return { type: "downloading" };
  }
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

/** The phases in which a download has Settled (see GLOSSARY.md). */
export type SettledPhase = "failed" | "cancelled" | "completed";

/**
 * Whether nothing more will happen to the download without the user. A
 * paused download has not Settled; neither has one waiting to retry.
 */
export function isSettled(phase: DownloadPhase): phase is SettledPhase {
  return phase === "failed" || phase === "cancelled" || phase === "completed";
}

/** How a download Settled, or null while it has not. */
export function settleOutcome(phase: DownloadPhase): SettledPhase | null {
  return isSettled(phase) ? phase : null;
}

/** Unsettled, and will move on without the user: everything but paused. */
export function movesOnItsOwn(phase: DownloadPhase): boolean {
  return !isSettled(phase) && phase !== "paused";
}

/**
 * Queued, underway, paused or completed: the Better Edition finds of a copy
 * are hidden while another of them is. A download that failed or was cancelled
 * hides nothing, and neither does one waiting to retry, which may fail for good.
 */
export function takesCareOfCopy(phase: DownloadPhase): boolean {
  return phase === "completed" || (!isSettled(phase) && phase !== "retry-wait");
}

/** The engine is working on the download right now. */
export function isWorking(phase: DownloadPhase): boolean {
  return (
    phase === "resolving" || phase === "downloading" || phase === "packing"
  );
}

/** A real failure: never a cancel the user chose, nor a scheduled retry. */
export function downloadNeedsAttention(phase: DownloadPhase): boolean {
  return phase === "failed";
}

/**
 * What the user may ask of one download. `retry` is "retry now" while a retry
 * is scheduled, "retry" after a failure, and "download again" once cancelled
 * or completed.
 */
export const DOWNLOAD_ACTIONS = ["pause", "resume", "cancel", "retry"] as const;
export type DownloadAction = (typeof DOWNLOAD_ACTIONS)[number];

const ALLOWED_ACTIONS: Record<DownloadPhase, readonly DownloadAction[]> = {
  queued: ["pause", "cancel"],
  resolving: ["pause", "cancel"],
  downloading: ["pause", "cancel"],
  // The archive is being written: stopping now would leave half a file.
  packing: [],
  paused: ["resume", "cancel"],
  "retry-wait": ["cancel", "retry"],
  failed: ["retry"],
  cancelled: ["retry"],
  completed: ["retry"],
};

/**
 * The actions the user may take in a phase. Screens offer exactly these and
 * the server refuses anything else.
 */
export function downloadActions(
  phase: DownloadPhase
): Readonly<Record<DownloadAction, boolean>> {
  const allowed = ALLOWED_ACTIONS[phase];
  return {
    pause: allowed.includes("pause"),
    resume: allowed.includes("resume"),
    cancel: allowed.includes("cancel"),
    retry: allowed.includes("retry"),
  };
}

const isDownloadState: Guard<DownloadState> = anyOf(
  objectOf({
    type: literal("retry-wait"),
    retryAt: isString,
    retryCount: isNumber,
  }),
  objectOf({
    type: literal(...DOWNLOAD_PHASES.filter((phase) => phase !== "retry-wait")),
  })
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
    scanPath: optional(isString),
    message: nullable(isString),
  })
);

export const isDownloadHistoryPage: Guard<DownloadHistoryPage> = objectOf({
  items: arrayOf(isDownloadTask),
  total: isNumber,
});
