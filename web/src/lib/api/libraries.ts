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
  type GetRequestOptions,
  request,
  requestGet,
  requestRefresh,
  send,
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

export const kavitaStatus = (options?: GetRequestOptions) =>
  requestRefresh<KavitaStatus>("/kavita/status", options);

/** `sameServer` is the user's answer when an earlier reply asked for it. */
export const saveConnection = (conn: KavitaConnection, sameServer?: boolean) =>
  send<SaveConnectionReply>("POST", "/kavita/connection", {
    ...conn,
    sameServer,
  });

export const testConnection = (conn: Partial<KavitaConnection>) =>
  send<TestConnectionReply>("POST", "/kavita/connection/test", conn);

export const restoreConnection = () =>
  request<RestoreConnectionReply>("/kavita/connection/restore", {
    method: "POST",
  });

export const libraries = (options?: GetRequestOptions) =>
  requestGet<KavitaLibrary[]>("/kavita/libraries", options);

export const librarySeries = (libraryId: number, options?: GetRequestOptions) =>
  requestGet<SeriesRow[]>(`/kavita/libraries/${libraryId}/series`, options);

export const libraryOverride = (id: number, options?: GetRequestOptions) =>
  requestGet<LibraryOverrideReply>(`/libraries/${id}/override`, options);

export const saveLibraryOverride = (
  id: number,
  patch: Partial<Omit<LibraryOverrideReply, "libraryId">>
) => send<OkReply>("PUT", `/libraries/${id}/override`, patch);

/** Matched series whose confidence is below the review threshold (local DB only). */
export const lowConfidenceCount = (options?: GetRequestOptions) =>
  requestGet<LowConfidenceReply>("/series/low-confidence", options);

export const reviewSeries = (options?: GetRequestOptions) =>
  requestGet<SeriesRow[]>("/series/needs-review", options);
