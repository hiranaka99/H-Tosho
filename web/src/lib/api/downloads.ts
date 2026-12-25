import { isDoujinSource } from "../../../../server/src/contracts/doujin";
import {
  arrayOf,
  isBoolean,
  isNumber,
  isString,
  isStringArray,
  maybe,
  objectOf,
  optional,
  type Guard,
} from "../../../../server/src/contracts/guards";
import type { DoujinSource } from "../../../../server/src/contracts/doujin";
import type {
  DownloadTask,
  DownloadHistoryPage,
  DownloadLibraryState,
} from "../../../../server/src/contracts/downloads";
import type {
  BulkDownloadActionReply,
  ClearDownloadsReply,
  DoujinSearchResult,
  DownloadedGallery,
  DuplicateCheck,
  DuplicateMatch,
  FilesReply,
  OkReply,
  StartDownloadReply,
  StartMergedDownloadsReply,
} from "../../../../server/src/contracts/replies";
import {
  ApiError,
  type GetRequestOptions,
  request,
  requestGet,
  send,
} from "./core";

export type {
  DownloadEvent,
  DuplicateReport,
  DuplicateCheck,
  DownloadedGallery,
} from "../../../../server/src/contracts/replies";

export type {
  DownloadTask,
  DownloadLibraryState,
  DownloadHistoryPage,
} from "../../../../server/src/contracts/downloads";

const isDuplicateMatch: Guard<DuplicateMatch> = objectOf({
  title: isString,
  source: isString,
  galleryId: isString,
  artists: isStringArray,
  language: maybe(isString),
  pageCount: optional(isNumber),
  path: optional(isString),
  taskId: optional(isNumber),
  status: isString,
  reasons: isStringArray,
  confirmed: optional(isBoolean),
  betterEdition: optional(isBoolean),
});

const isDuplicateCheck: Guard<DuplicateCheck> = objectOf({
  reports: arrayOf(
    objectOf({
      source: isDoujinSource,
      galleryId: isString,
      title: isString,
      matches: arrayOf(isDuplicateMatch),
    })
  ),
  warnings: isStringArray,
});

/**
 * The duplicate report a `possible-duplicate` refusal carries; `null` for any
 * other error, or a refusal whose report this bundle cannot read.
 */
export function duplicateCheckOf(error: unknown): DuplicateCheck | null {
  return error instanceof ApiError &&
    error.message === "possible-duplicate" &&
    isDuplicateCheck(error.details)
    ? error.details
    : null;
}

export interface StartDownloadInput {
  source: DoujinSource;
  galleryId: string;
  /** Canonical gallery URL; frozen as the queued task's origin. */
  url?: string;
  title?: string;
  allowDuplicate?: boolean;
}

export const startDownload = (body: StartDownloadInput) =>
  send<StartDownloadReply>("POST", "/downloads", body);

export const startMergedDownloads = (body: {
  mergeFolder: string;
  items: {
    source: DoujinSource;
    galleryId: string;
    url?: string;
    chapter?: number;
    allowDuplicate?: boolean;
  }[];
}) => send<StartMergedDownloadsReply>("POST", "/downloads/merged", body);

export const checkDuplicates = (
  items: { source: DoujinSource; galleryId: string; url?: string }[]
) => send<DuplicateCheck>("POST", "/downloads/duplicates", { items });

export const libraryMatches = (items: DoujinSearchResult[]) =>
  send<DuplicateCheck>("POST", "/downloads/library-matches", {
    items: items.map(
      ({
        source,
        galleryId,
        title,
        titleAlt,
        artists,
        groups,
        language,
        pageCount,
        tags,
      }) => ({
        source,
        galleryId,
        title,
        titleAlt,
        artists,
        groups,
        language,
        pageCount,
        ...(tags?.length ? { tags: tags.slice(0, 500) } : {}),
      })
    ),
  });

export const downloads = (options?: GetRequestOptions) =>
  requestGet<DownloadTask[]>("/downloads", options);

/** Older completed downloads beyond the live list, newest finish first. */
export const downloadHistory = (
  offset: number,
  limit = 50,
  options?: GetRequestOptions
) =>
  requestGet<DownloadHistoryPage>(
    `/downloads/history?offset=${offset}&limit=${limit}`,
    options
  );

/** Kavita import state for completed downloads, keyed by task id. */
export const downloadLibrary = (ids: number[], options?: GetRequestOptions) =>
  requestGet<Record<string, DownloadLibraryState>>(
    `/downloads/library?ids=${ids.join(",")}`,
    options
  );

export const downloadsCompleted = (options?: GetRequestOptions) =>
  requestGet<DownloadedGallery[]>("/downloads/completed", options);

/** .cbz files on disk for a gallery (completed task first, per-gallery folder as fallback). */
export const galleryFiles = (
  source: DoujinSource,
  galleryId: string,
  title: string,
  options?: GetRequestOptions
) =>
  requestGet<FilesReply>(
    `/downloads/gallery-files?source=${encodeURIComponent(source)}&galleryId=${encodeURIComponent(galleryId)}&title=${encodeURIComponent(title)}`,
    options
  );

export const downloadAction = (
  id: number,
  action: "pause" | "resume" | "cancel" | "retry"
) => request<OkReply>(`/downloads/${id}/${action}`, { method: "POST" });

export const prioritizeDownload = (id: number) =>
  request<OkReply>(`/downloads/${id}/prioritize`, { method: "POST" });

export const pauseAllDownloads = () =>
  request<BulkDownloadActionReply>("/downloads/pause-all", {
    method: "POST",
  });

export const resumeAllDownloads = () =>
  request<BulkDownloadActionReply>("/downloads/resume-all", {
    method: "POST",
  });

export const retryFailedDownloads = () =>
  request<BulkDownloadActionReply>("/downloads/retry-failed", {
    method: "POST",
  });

export const deleteDownload = (id: number) =>
  request<OkReply>(`/downloads/${id}`, { method: "DELETE" });

export const clearCompletedDownloads = () =>
  request<ClearDownloadsReply>("/downloads/clear-completed", {
    method: "POST",
  });

export const clearCancelledDownloads = () =>
  request<ClearDownloadsReply>("/downloads/clear-cancelled", {
    method: "POST",
  });
