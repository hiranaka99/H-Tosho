import { BETTER_EDITION_LIBRARY_LIMIT } from "./betterEditionSearch.js";
import { isDoujinSource, type DoujinSource } from "./doujin.js";
import {
  isPositiveId,
  isRecord,
  isStringArray,
  isStringRecord,
} from "./guards.js";
import { isUndoApproval, type UndoCommand } from "./taskUndo.js";
import type { RestoreMetadataCommand } from "./metadataRestore.js";
import {
  FOLLOWING_TARGET_LIMIT,
  type CheckWatchedSearchesCommand,
} from "./following.js";
import type { MergeProtectionState } from "./mergeProtection.js";
/** Types of background jobs the queue can run. */
export const JOB_TYPES = [
  "scan-new",
  "scan-matchable",
  "refresh-matched",
  "scan-downloaded",
  "match-unmatched",
  "match-library",
  "match-series",
  "sync-series",
  "apply-series",
  "restore-metadata",
  "undo-task",
  "clear-overrides",
  "check-watched-searches",
  "edit-comicinfo",
  "merge-series",
  "delete-series",
  "delete-archive",
  "find-better-editions",
] as const;

export type JobType = (typeof JOB_TYPES)[number];

/** Whether a Task of this type searches Doujin Providers, so it needs the doujinshi features. */
export const searchesDoujinProviders = (type: JobType): boolean =>
  type === "check-watched-searches" || type === "find-better-editions";

/** Starting or retrying a merge with gallery downloads also needs the user's consent. */
export function needsDoujinFeatures(type: string, downloads: unknown): boolean {
  return (
    (isJobType(type) && searchesDoujinProviders(type)) ||
    (type === "merge-series" &&
      Array.isArray(downloads) &&
      downloads.length > 0)
  );
}

export { JOB_STATUSES, type JobStatus } from "./jobStatus.js";

export function isJobType(value: unknown): value is JobType {
  return typeof value === "string" && JOB_TYPES.some((type) => type === value);
}

export interface JobContext {
  /** The affected series, or a sample of them when `seriesCount` is larger. */
  series: { id: number; name: string }[];
  /**
   * How many series the Task affects, recorded when `series` holds only a
   * sample. Execution never reads it: its targets are the command's own.
   */
  seriesCount?: number;
  libraryId?: number;
  libraryName?: string;
}

/** Whether a context holds only a sample of the series it affects. */
export function isSampledContext(
  context: Pick<JobContext, "series" | "seriesCount"> | undefined
): boolean {
  return (context?.seriesCount ?? 0) > (context?.series.length ?? 0);
}

/** Newest log lines returned for one job; long library jobs can write many thousands. */
export const JOB_LOG_LIMIT = 2000;

export interface SeriesTargets {
  libraryId?: number;
  seriesId?: number;
  seriesIds?: number[];
}
export interface DownloadDiscoveryCommand {
  path: string;
  connectionKey: string;
  seriesName?: string;
}
export interface ApplySeriesCommand {
  seriesId: number;
  providerId: string;
  providerSeriesId: string;
  selectedTitle?: string;
  excludedFields?: string[];
  cover?: boolean;
  score?: number;
}
export interface EditComicInfoCommand {
  path: string;
  seriesId?: number;
  xml?: string;
  fields?: Record<string, string>;
}
export interface MergeSeriesCommand {
  seriesId?: number;
  targetDir?: string;
  sourceFiles?: string[];
  chapters?: Record<string, string>;
  sourceSeriesIds?: number[];
  existingChapters?: Record<string, string>;
  /** Optional Series metadata and Kavita display name; the target folder is retained. */
  seriesName?: string;
  downloads?: {
    source: DoujinSource;
    galleryId: string;
    title: string;
    chapter: string;
    allowDuplicate?: boolean;
    url?: string;
  }[];
}
export interface JobExecutionState {
  context?: JobContext;
  contextPendingSeriesIds?: number[];
  mergeDownloadIds?: Record<string, number>;
  sourceFiles?: string[];
  chapters?: Record<string, string>;
  mergeProtection?: MergeProtectionState;
}
/** Read-only transport projection for legacy history and shared target resolution. */
type Flat<T> = { [K in keyof T]: T[K] };

/** Flat, so a Task's payload also reads as the plain JSON object the web app gets. */
export type JobPayload = Flat<
  Partial<
    SeriesTargets &
      ApplySeriesCommand &
      EditComicInfoCommand &
      MergeSeriesCommand &
      DownloadDiscoveryCommand &
      RestoreMetadataCommand &
      UndoCommand &
      CheckWatchedSearchesCommand & {
        /** The Kavita libraries a Better Edition Search covers. */
        libraryIds: number[];
      }
  > &
    JobExecutionState
>;
export interface JobPayloads {
  "scan-matchable": Record<string, never>;
  "refresh-matched": Record<string, never>;
  "scan-downloaded": DownloadDiscoveryCommand;
  "scan-new": Pick<SeriesTargets, "libraryId">;
  "match-unmatched": Pick<SeriesTargets, "libraryId">;
  "match-library": { libraryId: number };
  "match-series": (
    | { seriesId: number; seriesIds?: number[] }
    | { seriesIds: number[]; seriesId?: number }
  ) & { libraryId?: number };
  "sync-series":
    | { libraryId: number; seriesIds?: number[] }
    | { seriesIds: number[]; libraryId?: number };
  "apply-series": ApplySeriesCommand;
  "restore-metadata": RestoreMetadataCommand;
  "undo-task": UndoCommand;
  "clear-overrides": Pick<SeriesTargets, "libraryId">;
  "check-watched-searches": CheckWatchedSearchesCommand;
  "edit-comicinfo": EditComicInfoCommand;
  "merge-series": MergeSeriesCommand;
  "delete-series": { seriesId: number };
  /** `path` is one of the .cbz files H-Tosho lists for the series. */
  "delete-archive": { seriesId: number; path: string };
  /**
   * A Better Edition Search for the Owned Copies of one series, or of the
   * Kavita libraries named. `searchEverythingAgain` ignores the memory of what
   * was searched.
   */
  "find-better-editions": (
    | { seriesId: number; libraryIds?: undefined }
    | { libraryIds: number[]; seriesId?: undefined }
  ) & { searchEverythingAgain?: boolean };
}
export type JobCommand = {
  [T in JobType]: { type: T; payload: JobPayloads[T] };
}[JobType];

const fieldsByType: Record<JobType, readonly string[]> = {
  "scan-matchable": [],
  "refresh-matched": [],
  "scan-downloaded": ["path", "connectionKey", "seriesName"],
  "scan-new": ["libraryId"],
  "match-unmatched": ["libraryId"],
  "match-library": ["libraryId"],
  "match-series": ["seriesId", "seriesIds", "libraryId"],
  "sync-series": ["seriesIds", "libraryId"],
  "apply-series": [
    "seriesId",
    "providerId",
    "providerSeriesId",
    "selectedTitle",
    "excludedFields",
    "cover",
    "score",
  ],
  "undo-task": ["sourceJobId", "connectionKey", "reviews"],
  "restore-metadata": ["seriesId", "connectionKey", "planId"],
  "clear-overrides": ["libraryId"],
  "check-watched-searches": ["mode", "watchIds"],
  "edit-comicinfo": ["seriesId", "path", "xml", "fields"],
  "merge-series": [
    "seriesId",
    "sourceSeriesIds",
    "sourceFiles",
    "targetDir",
    "chapters",
    "existingChapters",
    "downloads",
    "seriesName",
  ],
  "delete-series": ["seriesId"],
  "delete-archive": ["seriesId", "path"],
  "find-better-editions": ["seriesId", "libraryIds", "searchEverythingAgain"],
};
const id = isPositiveId;
const strings = isStringArray;

export function validMergeChapter(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    !trimmed ||
    (/^\d+(?:\.\d+)?$/.test(trimmed) &&
      Number(trimmed) > 0 &&
      Number(trimmed) < Number.MAX_SAFE_INTEGER)
  );
}

export function validateMergeDownloads(
  value: unknown
): asserts value is MergeSeriesCommand["downloads"] {
  if (value === undefined) return;
  if (!Array.isArray(value))
    throw new Error("downloads must be a list of galleries");
  const keys = new Set<string>();
  for (const entry of value as unknown[]) {
    if (!isRecord(entry))
      throw new Error(
        "Each merge download needs a supported source, galleryId, and title"
      );
    if (
      !isDoujinSource(entry.source) ||
      typeof entry.galleryId !== "string" ||
      !entry.galleryId.trim() ||
      typeof entry.title !== "string"
    )
      throw new Error(
        "Each merge download needs a supported source, galleryId, and title"
      );
    if (entry.url !== undefined) {
      if (typeof entry.url !== "string")
        throw new Error("Merge download urls must be strings");
      try {
        const parsed = new URL(entry.url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
          throw new Error("bad");
      } catch {
        throw new Error("Merge download urls must be absolute http(s) URLs");
      }
    }
    if (
      entry.allowDuplicate !== undefined &&
      typeof entry.allowDuplicate !== "boolean"
    )
      throw new Error("allowDuplicate must be a boolean");
    if (!validMergeChapter(entry.chapter))
      throw new Error("Download chapters must be positive numbers or blank");
    const key = `${entry.source}:${entry.galleryId}`;
    if (keys.has(key))
      throw new Error("A gallery can only appear once in merge downloads");
    keys.add(key);
  }
}

/** Reject malformed commands before they become queued background failures. */
export function parseJobCommand(type: unknown, value: unknown): JobCommand {
  if (!isJobType(type)) throw new Error("Unsupported job type");
  if (!isRecord(value)) throw new Error("Job payload must be an object");
  const raw = value;
  if (
    type === "check-watched-searches" &&
    Object.keys(raw).some(
      (key) =>
        !["type", "context", "contextPendingSeriesIds"].includes(key) &&
        !fieldsByType[type].includes(key)
    )
  )
    throw new Error("Unknown Following check field");
  const payload: Record<string, unknown> = {};
  for (const field of fieldsByType[type])
    if (raw[field] !== undefined) payload[field] = raw[field];
  const command = { type, payload };
  assertJobCommand(command, payload);
  return command;
}

/**
 * The field-by-field checks behind `parseJobCommand`. Each command type's
 * fields are checked here, so a command that passes has that type's payload.
 * `payload` is `command.payload`, as a record so its fields can be read and normalised.
 */
function assertJobCommand(
  command: { type: JobType; payload: object },
  payload: Record<string, unknown>
): asserts command is JobCommand {
  const { type } = command;
  for (const key of ["libraryId", "seriesId"])
    if (payload[key] !== undefined && !id(payload[key]))
      throw new Error(`${key} must be a positive integer`);
  if (
    payload.seriesIds !== undefined &&
    (!Array.isArray(payload.seriesIds) || !payload.seriesIds.every(id))
  )
    throw new Error("seriesIds must contain positive integers");
  if (Array.isArray(payload.seriesIds))
    payload.seriesIds = [...new Set(payload.seriesIds)];
  if (
    payload.sourceSeriesIds !== undefined &&
    (!Array.isArray(payload.sourceSeriesIds) ||
      payload.sourceSeriesIds.length > 500 ||
      !payload.sourceSeriesIds.every(id) ||
      new Set(payload.sourceSeriesIds).size !== payload.sourceSeriesIds.length)
  )
    throw new Error(
      "sourceSeriesIds must contain up to 500 unique positive integers"
    );
  if (type === "check-watched-searches") {
    if (
      payload.mode !== undefined &&
      payload.mode !== "manual" &&
      payload.mode !== "due"
    )
      throw new Error("Following check mode must be manual or due");
    if (
      payload.watchIds !== undefined &&
      (!Array.isArray(payload.watchIds) ||
        !payload.watchIds.length ||
        payload.watchIds.length > FOLLOWING_TARGET_LIMIT ||
        !payload.watchIds.every(id))
    )
      throw new Error(`Choose 1–${FOLLOWING_TARGET_LIMIT} positive watch IDs`);
    if (Array.isArray(payload.watchIds))
      payload.watchIds = [...new Set(payload.watchIds)];
    if (payload.mode === "due" && !payload.watchIds)
      throw new Error(
        "Scheduled Following checks require explicit due watch IDs"
      );
  }
  if (payload.sourceFiles !== undefined && !strings(payload.sourceFiles))
    throw new Error("sourceFiles must be a list of paths");
  for (const key of [
    "path",
    "targetDir",
    "providerId",
    "providerSeriesId",
    "selectedTitle",
    "xml",
  ])
    if (payload[key] !== undefined && typeof payload[key] !== "string")
      throw new Error(`${key} must be a string`);
  for (const key of ["fields", "chapters", "existingChapters"])
    if (payload[key] !== undefined && !isStringRecord(payload[key]))
      throw new Error(`${key} must contain string values`);
  if (payload.cover !== undefined && typeof payload.cover !== "boolean")
    throw new Error("cover must be a boolean");
  if (
    payload.searchEverythingAgain !== undefined &&
    typeof payload.searchEverythingAgain !== "boolean"
  )
    throw new Error("searchEverythingAgain must be true or false");
  if (
    payload.score !== undefined &&
    (typeof payload.score !== "number" ||
      !Number.isFinite(payload.score) ||
      payload.score < 0 ||
      payload.score > 1)
  )
    throw new Error("score must be between 0 and 1");
  if (payload.excludedFields !== undefined && !strings(payload.excludedFields))
    throw new Error("excludedFields must be a list of strings");
  if (type === "match-library" && !id(payload.libraryId))
    throw new Error("libraryId required");
  if (
    (type === "apply-series" ||
      type === "delete-series" ||
      type === "delete-archive") &&
    !id(payload.seriesId)
  )
    throw new Error("seriesId required");
  if (type === "find-better-editions") {
    const { libraryIds } = payload;
    if (
      libraryIds !== undefined &&
      (!Array.isArray(libraryIds) ||
        !libraryIds.length ||
        libraryIds.length > BETTER_EDITION_LIBRARY_LIMIT ||
        !libraryIds.every(id))
    )
      throw new Error(
        `libraryIds must contain 1–${BETTER_EDITION_LIBRARY_LIMIT} positive integers`
      );
    if (Array.isArray(libraryIds))
      payload.libraryIds = [...new Set(libraryIds)];
    if (libraryIds !== undefined && payload.seriesId !== undefined)
      throw new Error("Name one series or the libraries to search, not both");
    if (libraryIds === undefined && !id(payload.seriesId))
      throw new Error("seriesId or libraryIds required");
  }
  if (
    type === "apply-series" &&
    (!payload.providerId || !payload.providerSeriesId)
  )
    throw new Error("providerId and providerSeriesId required");
  if (
    type === "undo-task" &&
    (!id(payload.sourceJobId) ||
      typeof payload.connectionKey !== "string" ||
      !payload.connectionKey ||
      !isUndoApproval(payload) ||
      !payload.reviews.length)
  )
    throw new Error("Reviewed Task required");
  if (type === "restore-metadata") {
    if (!id(payload.seriesId)) throw new Error("seriesId required");
    if (
      typeof payload.connectionKey !== "string" ||
      !payload.connectionKey.trim() ||
      payload.connectionKey.length > 2048
    )
      throw new Error("Kavita connection required");
    if (
      typeof payload.planId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        payload.planId
      )
    )
      throw new Error("Approved restore plan required");
  }
  if (
    type === "match-series" &&
    !id(payload.seriesId) &&
    !(Array.isArray(payload.seriesIds) && payload.seriesIds.length)
  )
    throw new Error("seriesId or seriesIds required");
  if (
    type === "sync-series" &&
    !id(payload.libraryId) &&
    !(Array.isArray(payload.seriesIds) && payload.seriesIds.length)
  )
    throw new Error("seriesIds or libraryId required");
  if ((type === "edit-comicinfo" || type === "delete-archive") && !payload.path)
    throw new Error("path required");
  if (type === "scan-downloaded") {
    if (
      typeof payload.path !== "string" ||
      !/^(?:[\\/]|[a-z]:[\\/])/i.test(payload.path) ||
      payload.path.includes("\0")
    )
      throw new Error("An absolute download path is required");
    if (
      typeof payload.connectionKey !== "string" ||
      !payload.connectionKey.trim()
    )
      throw new Error("Kavita connection required");
    if (
      payload.seriesName !== undefined &&
      (typeof payload.seriesName !== "string" || !payload.seriesName.trim())
    )
      throw new Error("Series name must be non-empty text");
  }
  if (type === "merge-series") {
    if (payload.seriesName !== undefined) {
      if (
        typeof payload.seriesName !== "string" ||
        !payload.seriesName.trim() ||
        /[\u0000-\u001f\u007f]/.test(payload.seriesName)
      )
        throw new Error(
          "Series name must be non-empty text without control characters"
        );
      payload.seriesName = payload.seriesName.trim();
    }
    validateMergeDownloads(payload.downloads);
    for (const field of ["chapters", "existingChapters"]) {
      const chapters = payload[field];
      if (
        isStringRecord(chapters) &&
        !Object.values(chapters).every(validMergeChapter)
      )
        throw new Error("Chapter numbers must be positive numbers or blank");
    }
  }
  if (
    type === "merge-series" &&
    ((!payload.targetDir && !payload.seriesId) ||
      (!payload.sourceFiles?.length &&
        !(Array.isArray(payload.downloads) && payload.downloads.length)))
  )
    throw new Error(
      "Merge requires a target and at least one archive or gallery"
    );
}
