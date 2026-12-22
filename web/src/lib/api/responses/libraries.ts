import { seriesMatchFields } from "./seriesMatchFields";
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
} from "../../../../../server/src/contracts/guards";
import { isTitleLanguage } from "../../../../../server/src/contracts/titleLanguage";
import type { KavitaLibrary, SeriesRow } from "../libraries";
import { isLibraryContentType } from "../../../../../server/src/contracts/libraryContentType";

export const isKavitaLibrary: Guard<KavitaLibrary> = objectOf({
  id: isNumber,
  name: isString,
  path: optional(isString),
  paths: optional(isStringArray),
  mediaFormat: optional(isString),
  monitor: optional(isBoolean),
});

export const isSeriesRow: Guard<SeriesRow> = objectOf({
  id: isNumber,
  libraryId: optional(isNumber),
  libraryName: optional(isString),
  name: isString,
  slug: optional(isString),
  bookCount: optional(isNumber),
  pageCount: maybe(isNumber),
  cover: maybe(isString),
  ...seriesMatchFields,
  dateAdded: maybe(isString),
  artists: optional(isStringArray),
  tags: optional(isStringArray),
});

export const isKavitaStatusReply = objectOf({
  configured: isBoolean,
  baseUrl: optional(isString),
  hasApiKey: optional(isBoolean),
  version: maybe(isString),
  apiVersion: optional(isString),
  error: maybe(isString),
});

export const isSaveConnectionReply = objectOf({
  saved: isBoolean,
  /** Nothing was saved: the user must first say whether this is the same Kavita server. */
  askSameServer: maybe(isBoolean),
  connected: isBoolean,
  test: isString,
  canRestore: isBoolean,
  /** The saved server's version and test error; the server's status cache already holds them. */
  version: maybe(isString),
  error: maybe(isString),
  /** The new address is the same Kavita server, so its records moved there. */
  recordsMoved: maybe(isBoolean),
  installationChanged: maybe(isBoolean),
  /** The address the save replaced: blank when none was saved. */
  previousBaseUrl: isString,
});

export const isTestConnectionReply = objectOf({
  connected: isBoolean,
  test: isString,
});
export const isRestoreConnectionReply = objectOf({
  restored: isBoolean,
  baseUrl: isString,
});
export const isKavitaLibraryList = arrayOf(isKavitaLibrary);
export const isSeriesRowList = arrayOf(isSeriesRow);
export const isLibraryOverrideReply = objectOf({
  libraryId: isNumber,
  priority: isStringArray,
  autoMatch: isBoolean,
  titleLanguage: maybe(isTitleLanguage),
  contentType: optional(isLibraryContentType),
});

export const isLowConfidenceReply = objectOf({
  count: isNumber,
  threshold: isNumber,
});
