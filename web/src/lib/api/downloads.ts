import type { DoujinSource } from "../../../../server/src/contracts/doujin";
import {
  type DownloadTask,
  isDownloadHistoryPage,
  isDownloadTask,
} from "../../../../server/src/contracts/downloads";
import {
  ApiError,
  type RequestSignalOption,
  request,
  requestGet,
} from "./core";
import type { DoujinSearchResult } from "./doujin";
import { isOk } from "./responses/common";
import {
  isDuplicateCheck,
  isStartDownloadReply,
  isStartMergedDownloadsReply,
  isDownloadTaskList,
  isDownloadLibraryRecord,
  isDownloadedGalleryList,
  isFilesReply,
  isBulkDownloadActionReply,
  isClearDownloadsReply,
} from "./responses/downloads";

export type {
  DownloadStatus,
  DownloadTask,
  DownloadLibraryState,
  DownloadHistoryPage,
} from "../../../../server/src/contracts/downloads";

/** A single frame pushed over the download SSE stream. */
export type DownloadEvent =
  | { type: "snapshot"; tasks: DownloadTask[] }
  | { type: "task"; task: DownloadTask }
  | { type: "removed"; ids: number[] };

export interface DuplicateMatch {
  title: string;
  source: string;
  galleryId: string;
  artists: string[];
  language?: string | null;
  pageCount?: number;
  path?: string;
  taskId?: number;
  status: string;
  reasons: string[];
  confirmed?: boolean;
  /** The checked gallery is an uncensored/decensored edition of this owned copy. */
  betterEdition?: boolean;
}
export interface DuplicateReport {
  source: DoujinSource;
  galleryId: string;
  title: string;
  matches: DuplicateMatch[];
}
export interface DuplicateCheck {
  reports: DuplicateReport[];
  warnings: string[];
}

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

/** A gallery with a completed download task (duplicate-download guard). */
export interface DownloadedGallery {
  source: DoujinSource;
  galleryId: string;
  title: string | null;
  finishedAt: string | null;
}

export const startDownload = (body: {
  source: DoujinSource;
  galleryId: string;
  url?: string;
  title?: string;
  format?: "cbz" | "folder";
  mergeFolder?: string;
  chapter?: number;
  allowDuplicate?: boolean;
}) =>
  request(isStartDownloadReply, "/downloads", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const startMergedDownloads = (body: {
  mergeFolder: string;
  items: {
    source: DoujinSource;
    galleryId: string;
    url?: string;
    chapter?: number;
    allowDuplicate?: boolean;
  }[];
}) =>
  request(isStartMergedDownloadsReply, "/downloads/merged", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const checkDuplicates = (
  items: { source: DoujinSource; galleryId: string; url?: string }[],
  refreshLibrary = false
) =>
  request(isDuplicateCheck, "/downloads/duplicates", {
    method: "POST",
    body: JSON.stringify({ items, refreshLibrary }),
  });

export const libraryMatches = (items: DoujinSearchResult[]) =>
  request(isDuplicateCheck, "/downloads/library-matches", {
    method: "POST",
    body: JSON.stringify({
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
    }),
  });

export const downloads = (options?: RequestSignalOption) =>
  requestGet(isDownloadTaskList, "/downloads", options);

/** Older completed downloads beyond the live list, newest finish first. */
export const downloadHistory = (
  offset: number,
  limit = 50,
  options?: RequestSignalOption
) =>
  requestGet(
    isDownloadHistoryPage,
    `/downloads/history?offset=${offset}&limit=${limit}`,
    options
  );

/** Kavita import state for completed downloads, keyed by task id. */
export const downloadLibrary = (ids: number[], options?: RequestSignalOption) =>
  requestGet(
    isDownloadLibraryRecord,
    `/downloads/library?ids=${ids.join(",")}`,
    options
  );

/** Completed galleries for the duplicate-download badges. */
export const downloadsCompleted = (options?: RequestSignalOption) =>
  requestGet(isDownloadedGalleryList, "/downloads/completed", options);

/** .cbz files on disk for a gallery (completed task first, per-gallery folder as fallback). */
export const galleryFiles = (
  source: DoujinSource,
  galleryId: string,
  title: string,
  options?: RequestSignalOption
) =>
  requestGet(
    isFilesReply,
    `/downloads/gallery-files?source=${encodeURIComponent(source)}&galleryId=${encodeURIComponent(galleryId)}&title=${encodeURIComponent(title)}`,
    options
  );

export const download = (id: number, options?: RequestSignalOption) =>
  requestGet(isDownloadTask, `/downloads/${id}`, options);

export const downloadAction = (
  id: number,
  action: "pause" | "resume" | "cancel" | "retry"
) => request(isOk, `/downloads/${id}/${action}`, { method: "POST" });

export const prioritizeDownload = (id: number) =>
  request(isOk, `/downloads/${id}/prioritize`, { method: "POST" });

export const pauseAllDownloads = () =>
  request(isBulkDownloadActionReply, "/downloads/pause-all", {
    method: "POST",
  });

export const resumeAllDownloads = () =>
  request(isBulkDownloadActionReply, "/downloads/resume-all", {
    method: "POST",
  });

export const retryFailedDownloads = () =>
  request(isBulkDownloadActionReply, "/downloads/retry-failed", {
    method: "POST",
  });

export const deleteDownload = (id: number) =>
  request(isOk, `/downloads/${id}`, { method: "DELETE" });

export const clearCompletedDownloads = () =>
  request(isClearDownloadsReply, "/downloads/clear-completed", {
    method: "POST",
  });

export const clearCancelledDownloads = () =>
  request(isClearDownloadsReply, "/downloads/clear-cancelled", {
    method: "POST",
  });
