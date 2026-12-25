import type {
  KavitaStatus,
  SaveConnectionReply,
  KavitaLibrary,
  LibraryOverrideReply,
  LowConfidenceReply,
  OkReply,
  RestoreConnectionReply,
  SeriesRow,
  TestConnectionReply,
} from "../../../../server/src/contracts/replies";
import {
  type RequestSignalOption,
  request,
  requestGet,
  requestRefresh,
} from "./core";

export type {
  KavitaStatus,
  SaveConnectionReply,
  KavitaLibrary,
  SeriesRow,
} from "../../../../server/src/contracts/replies";

export interface KavitaConnection {
  baseUrl: string;
  apiKey: string;
}

export const kavitaStatus = (options?: RequestSignalOption) =>
  requestRefresh<KavitaStatus>("/kavita/status", options);

/** `sameServer` is the user's answer when an earlier reply asked for it. */
export const saveConnection = (conn: KavitaConnection, sameServer?: boolean) =>
  request<SaveConnectionReply>("/kavita/connection", {
    method: "POST",
    body: JSON.stringify({ ...conn, sameServer }),
  });

export const testConnection = (conn: Partial<KavitaConnection>) =>
  request<TestConnectionReply>("/kavita/connection/test", {
    method: "POST",
    body: JSON.stringify(conn),
  });

export const restoreConnection = () =>
  request<RestoreConnectionReply>("/kavita/connection/restore", {
    method: "POST",
  });

export const libraries = (options?: RequestSignalOption) =>
  requestGet<KavitaLibrary[]>("/kavita/libraries", options);

export const librarySeries = (
  libraryId: number,
  options?: RequestSignalOption
) => requestGet<SeriesRow[]>(`/kavita/libraries/${libraryId}/series`, options);

export const libraryOverride = (id: number, options?: RequestSignalOption) =>
  requestGet<LibraryOverrideReply>(`/libraries/${id}/override`, options);

export const saveLibraryOverride = (
  id: number,
  patch: Partial<Omit<LibraryOverrideReply, "libraryId">>
) =>
  request<OkReply>(`/libraries/${id}/override`, {
    method: "PUT",
    body: JSON.stringify(patch),
  });

/** Matched series whose confidence is below the review threshold (local DB only). */
export const lowConfidenceCount = (options?: RequestSignalOption) =>
  requestGet<LowConfidenceReply>("/series/low-confidence", options);

export const reviewSeries = (options?: RequestSignalOption) =>
  requestGet<SeriesRow[]>("/series/needs-review", options);
