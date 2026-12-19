import { isDoujinSource } from "../../../../../server/src/contracts/doujin";
import {
  isDownloadLibraryState,
  isDownloadTask,
} from "../../../../../server/src/contracts/downloads";
import {
  arrayOf,
  isBoolean,
  isNumber,
  isString,
  isStringArray,
  literal,
  maybe,
  nullable,
  objectOf,
  optional,
  recordOf,
  type Guard,
  anyOf,
} from "../../../../../server/src/contracts/guards";
import type {
  DownloadEvent,
  DuplicateMatch,
  DuplicateCheck,
  DownloadedGallery,
} from "../downloads";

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

export const isDuplicateCheck: Guard<DuplicateCheck> = objectOf({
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

export const isDownloadedGallery: Guard<DownloadedGallery> = objectOf({
  source: isDoujinSource,
  galleryId: isString,
  title: nullable(isString),
  finishedAt: nullable(isString),
});

/** One frame of the download SSE stream. */
export const isDownloadEvent: Guard<DownloadEvent> = anyOf(
  objectOf({ type: literal("snapshot"), tasks: arrayOf(isDownloadTask) }),
  objectOf({ type: literal("task"), task: isDownloadTask }),
  objectOf({ type: literal("removed"), ids: arrayOf(isNumber) })
);

export const isStartDownloadReply = objectOf({
  id: isNumber,
  status: isString,
});
const isStartMergedDownloadItem = objectOf({
  source: isDoujinSource,
  galleryId: isString,
  id: optional(isNumber),
  error: optional(isString),
});
export const isStartMergedDownloadsReply = objectOf({
  items: arrayOf(isStartMergedDownloadItem),
});
export const isDownloadTaskList = arrayOf(isDownloadTask);
export const isDownloadLibraryRecord = recordOf(isDownloadLibraryState);
export const isDownloadedGalleryList = arrayOf(isDownloadedGallery);
export const isFilesReply = objectOf({ files: isStringArray });
/** `ids`: the downloads the server changed; it leaves the others alone. */
export const isBulkDownloadActionReply = objectOf({
  ok: isBoolean,
  count: isNumber,
  ids: maybe(arrayOf(isNumber)),
});
export const isClearDownloadsReply = objectOf({
  ok: isBoolean,
  removed: isNumber,
});
