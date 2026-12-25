import type { CoverRepairOutcome } from "../../../../server/src/contracts/coverRepair";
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
  type RequestSignalOption,
  request,
  requestGet,
  requestRefresh,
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

export const series = (id: number, options?: RequestSignalOption) =>
  requestGet<SeriesDetailReply>(`/series/${id}`, options);

/** Provider covers H-Tosho last applied to this series, when still current. */
export const appliedCover = (id: number, options?: RequestSignalOption) =>
  requestGet<AppliedCoverReply>(`/series/${id}/applied-cover`, options);

/** Kavita's volumes, and the volume covers last applied from this candidate (null when it never was). */
export const volumeCovers = (
  id: number,
  providerId: string,
  providerSeriesId: string,
  options?: RequestSignalOption
) =>
  requestGet<SeriesVolumeCovers>(
    `/series/${id}/volume-covers?${new URLSearchParams({ providerId, providerSeriesId })}`,
    options
  );

export const identify = (id: number, options?: RequestSignalOption) =>
  requestRefresh<MatchOutcome>(`/series/${id}/identify`, options);

export const manualMatch = (id: number, url: string) =>
  request<ManualMatchReply>(`/series/${id}/manual-match`, {
    method: "POST",
    body: JSON.stringify({ url }),
  });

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
  request<IdReply>(`/series/${id}/apply`, {
    method: "POST",
    body: JSON.stringify({ providerId, providerSeriesId, ...opts }),
  });

/** "Use first page": restore a missing series cover in Kavita. */
export const repairSeriesCover = (id: number) =>
  request<CoverRepairOutcome>(`/series/${id}/cover-repair`, {
    method: "POST",
  });

/** Manually unmatch a series (drops the local match row, then repairs the cover). */
export const unmatch = (id: number) =>
  request<UnmatchReply>(`/series/${id}/match`, {
    method: "DELETE",
  });

/** A candidate's metadata for one series, with its title choices (Edition Label kept). */
export const seriesCandidateMetadata = (
  seriesId: number,
  providerId: string,
  providerSeriesId: string,
  options?: RequestSignalOption
) =>
  requestGet<SeriesCandidateMetadata>(
    `/series/${seriesId}/candidates/${encodeURIComponent(providerId)}/${encodeURIComponent(providerSeriesId)}`,
    options
  );
