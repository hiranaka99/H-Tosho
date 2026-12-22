import type { SeriesMatchFields } from "./responses/seriesMatchFields";
import type { Guarded } from "../../../../server/src/contracts/guards";
import type { TitleLanguage } from "../../../../server/src/contracts/titleLanguage";
import {
  type RequestSignalOption,
  request,
  requestGet,
  requestRefresh,
} from "./core";
import { isOk } from "./responses/common";
import {
  isKavitaStatusReply,
  isSaveConnectionReply,
  isTestConnectionReply,
  isRestoreConnectionReply,
  isKavitaLibraryList,
  isSeriesRowList,
  isLibraryOverrideReply,
  isLowConfidenceReply,
} from "./responses/libraries";

export interface KavitaConnection {
  baseUrl: string;
  apiKey: string;
}

export interface KavitaLibrary {
  id: number;
  name: string;
  path?: string;
  paths?: string[];
  mediaFormat?: string;
  monitor?: boolean;
}

export interface SeriesRow extends SeriesMatchFields {
  id: number;
  libraryId?: number;
  libraryName?: string;
  name: string;
  slug?: string;
  bookCount?: number;
  /** Total page count across the series' chapters (Kavita-tracked). */
  pageCount?: number | null;
  cover?: string | null;
  /** When the series was added to Kavita (Kavita's series creation date). */
  dateAdded?: string | null;
  /** Provider artist names from the stored match metadata (empty when unmatched or unknown). */
  artists?: string[];
  /** Saved Kavita tags, with stored match tags as a fallback if metadata is unavailable. */
  tags?: string[];
}

export type KavitaStatus = Guarded<typeof isKavitaStatusReply>;

export type SaveConnectionReply = Guarded<typeof isSaveConnectionReply>;

export const kavitaStatus = (options?: RequestSignalOption) =>
  requestRefresh(isKavitaStatusReply, "/kavita/status", options);

/** `sameServer` is the user's answer when an earlier reply asked for it. */
export const saveConnection = (conn: KavitaConnection, sameServer?: boolean) =>
  request(isSaveConnectionReply, "/kavita/connection", {
    method: "POST",
    body: JSON.stringify({ ...conn, sameServer }),
  });

export const testConnection = (conn: Partial<KavitaConnection>) =>
  request(isTestConnectionReply, "/kavita/connection/test", {
    method: "POST",
    body: JSON.stringify(conn),
  });

export const restoreConnection = () =>
  request(isRestoreConnectionReply, "/kavita/connection/restore", {
    method: "POST",
  });

export const libraries = (options?: RequestSignalOption) =>
  requestGet(isKavitaLibraryList, "/kavita/libraries", options);

export const librarySeries = (
  libraryId: number,
  options?: RequestSignalOption
) =>
  requestGet(isSeriesRowList, `/kavita/libraries/${libraryId}/series`, options);

export const libraryOverride = (id: number, options?: RequestSignalOption) =>
  requestGet(isLibraryOverrideReply, `/libraries/${id}/override`, options);

export const saveLibraryOverride = (
  id: number,
  patch: Partial<{
    priority: string[];
    autoMatch: boolean;
    titleLanguage: TitleLanguage | null;
  }>
) =>
  request(isOk, `/libraries/${id}/override`, {
    method: "PUT",
    body: JSON.stringify(patch),
  });

/** Matched series whose confidence is below the review threshold (local DB only). */
export const lowConfidenceCount = (options?: RequestSignalOption) =>
  requestGet(isLowConfidenceReply, "/series/low-confidence", options);

export const reviewSeries = (options?: RequestSignalOption) =>
  requestGet(isSeriesRowList, "/series/needs-review", options);
