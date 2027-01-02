import type { CoverRepairOutcome } from "../../../../server/src/contracts/coverRepair";
import type {
  MergeProtectionPreview,
  MergeProtectionRequest,
} from "../../../../server/src/contracts/mergeProtection";
import type {
  FieldPolicy,
  ProtectedField,
} from "../../../../server/src/contracts/metadata";
import type { SeriesCandidateMetadata } from "../../../../server/src/contracts/providerResults";
import type {
  AppliedCoverReply,
  IdReply,
  ManualMatchReply,
  MatchOutcome,
  SeriesDetailReply,
} from "../../../../server/src/contracts/replies";
import type { UnmatchReply } from "../../../../server/src/contracts/unmatch";
import type { SeriesVolumeCovers } from "../../../../server/src/contracts/volumeCovers";
import {
  type GetRequestOptions,
  requestGet,
  requestRefresh,
  send,
} from "./core";

export type {
  SeriesMatch,
  KavitaTag,
  KavitaPerson,
  KavitaSeriesMetadata,
  MatchCandidate,
  MatchOutcome,
} from "../../../../server/src/contracts/replies";

export type { SeriesMetadata } from "../../../../server/src/providers/types";

export const series = (id: number, options?: GetRequestOptions) =>
  requestGet<SeriesDetailReply>(`/series/${id}`, options);

/** Provider covers H-Tosho last applied to this series, when still current. */
export const appliedCover = (id: number, options?: GetRequestOptions) =>
  requestGet<AppliedCoverReply>(`/series/${id}/applied-cover`, options);

/** Kavita's volumes, and the volume covers last applied from this candidate (null when it never was). */
export const volumeCovers = (
  id: number,
  providerId: string,
  providerSeriesId: string,
  options?: GetRequestOptions
) =>
  requestGet<SeriesVolumeCovers>(
    `/series/${id}/volume-covers?${new URLSearchParams({ providerId, providerSeriesId })}`,
    options
  );

export const identify = (id: number, options?: GetRequestOptions) =>
  requestRefresh<MatchOutcome>(`/series/${id}/identify`, options);

export const manualMatch = (id: number, url: string) =>
  send<ManualMatchReply>("POST", `/series/${id}/manual-match`, { url });

/** Queue Apply & Sync as a background job (the Kavita scan wait can take minutes). */
export const apply = (
  id: number,
  providerId: string,
  providerSeriesId: string,
  opts?: {
    selectedTitle?: string;
    excludedFields?: string[];
    cover?: boolean;
    score?: number;
  }
) =>
  send<IdReply>("POST", `/series/${id}/apply`, {
    providerId,
    providerSeriesId,
    ...opts,
  });

/** "Use first page": restore a missing series cover in Kavita. */
export const repairSeriesCover = (id: number) =>
  send<CoverRepairOutcome>("POST", `/series/${id}/cover-repair`);

/** Manually unmatch a series (drops the local match row, then repairs the cover). */
export const unmatch = (id: number) =>
  send<UnmatchReply>("DELETE", `/series/${id}/match`);

/** A candidate's metadata for one series, with its title choices (Edition Label kept). */
export const seriesCandidateMetadata = (
  seriesId: number,
  providerId: string,
  providerSeriesId: string,
  options?: GetRequestOptions
) =>
  requestGet<SeriesCandidateMetadata>(
    `/series/${seriesId}/candidates/${encodeURIComponent(providerId)}/${encodeURIComponent(providerSeriesId)}`,
    options
  );

export const fieldPolicy = (id: number, options?: GetRequestOptions) =>
  requestRefresh<FieldPolicy>(`/series/${id}/field-locks`, options);

export const saveFieldPolicy = (
  id: number,
  body: {
    lockedFields: ProtectedField[];
    expectedRevision: number;
  }
) => send<FieldPolicy>("PUT", `/series/${id}/field-locks`, body);

export const mergeProtectionPreview = (
  body: MergeProtectionRequest,
  signal?: AbortSignal
) =>
  send<MergeProtectionPreview>(
    "POST",
    "/merge-protection/preview",
    body,
    signal
  );
