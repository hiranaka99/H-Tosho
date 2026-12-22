import type { SeriesMatchFields } from "./responses/seriesMatchFields";
import { isCoverRepairOutcome } from "../../../../server/src/contracts/coverRepair";
import { isSeriesCandidateMetadata } from "../../../../server/src/contracts/providerResults";
import { isUnmatchResponse } from "../../../../server/src/contracts/unmatch";
import { isSeriesVolumeCovers } from "../../../../server/src/contracts/volumeCovers";
import {
  type RequestSignalOption,
  request,
  requestGet,
  requestRefresh,
} from "./core";
import { isIdReply } from "./responses/common";
import {
  isMatchOutcome,
  isSeriesDetailReply,
  isAppliedCoverReply,
  isManualMatchReply,
} from "./responses/series";

/** Local match row for a Kavita series (server `series_matches` table). */
export interface SeriesMatch extends SeriesMatchFields {
  id?: number;
  kavitaSeriesId: number;
  metadataJson?: string | null;
}

export interface KavitaTag {
  id: number;
  title: string | null;
}

export interface KavitaPerson {
  id: number;
  name: string | null;
}

/** Subset of Kavita's series metadata DTO that H-Tosho displays and edits; Kavita may leave fields out. */
export interface KavitaSeriesMetadata {
  summary?: string | null;
  genres?: KavitaTag[] | null;
  tags?: KavitaTag[] | null;
  writers?: KavitaPerson[] | null;
  coverArtists?: KavitaPerson[] | null;
  publishers?: KavitaPerson[] | null;
  /** H-Tosho writes provider "artists" into Kavita's penciller role. */
  pencillers?: KavitaPerson[] | null;
  imprints?: KavitaPerson[] | null;
  ageRating?: number;
  releaseYear?: number;
  language?: string | null;
  publicationStatus?: number;
  webLinks?: string | null;
}

export interface KavitaSeriesView {
  id: number;
  libraryId: number;
  name: string;
  slug: string;
  bookCount: number;
  cover?: string;
}

export interface SearchResult {
  providerId: string;
  providerSeriesId: string;
  title: string;
  type: string;
  year?: number;
  coverUrl?: string;
  summary?: string;
}

export type { SeriesMetadata } from "../../../../server/src/providers/types";

/** A scored match candidate (mirrors the server's CandidateMatch). */
export interface MatchCandidate extends SearchResult {
  score: number;
  /** Kavita stores this entry's id for the series. */
  idInKavita?: boolean;
}

export interface MatchOutcome {
  matched: boolean;
  /** The top candidate; null when no provider found one. */
  best?: MatchCandidate | null;
  candidates: MatchCandidate[];
  /** Providers that were actually consulted, in evaluation order. */
  searchedProviders: string[];
  /** Enabled providers skipped for this search (providerId -> reason). */
  skippedProviders?: Record<string, string>;
  /** Per-provider search failures (providerId -> message), when a provider was enabled but errored. */
  errors?: Record<string, string>;
}

export const series = (id: number, options?: RequestSignalOption) =>
  requestGet(isSeriesDetailReply, `/series/${id}`, options);

/** Provider covers H-Tosho last applied to this series, when still current. */
export const appliedCover = (id: number, options?: RequestSignalOption) =>
  requestGet(isAppliedCoverReply, `/series/${id}/applied-cover`, options);

/** Kavita's volumes, and the volume covers last applied from this candidate (null when it never was). */
export const volumeCovers = (
  id: number,
  providerId: string,
  providerSeriesId: string,
  options?: RequestSignalOption
) =>
  requestGet(
    isSeriesVolumeCovers,
    `/series/${id}/volume-covers?${new URLSearchParams({ providerId, providerSeriesId })}`,
    options
  );

export const identify = (id: number, options?: RequestSignalOption) =>
  requestRefresh(isMatchOutcome, `/series/${id}/identify`, options);

export const manualMatch = (id: number, url: string) =>
  request(isManualMatchReply, `/series/${id}/manual-match`, {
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
  request(isIdReply, `/series/${id}/apply`, {
    method: "POST",
    body: JSON.stringify({ providerId, providerSeriesId, ...opts }),
  });

/** "Use first page": restore a missing series cover in Kavita. */
export const repairSeriesCover = (id: number) =>
  request(isCoverRepairOutcome, `/series/${id}/cover-repair`, {
    method: "POST",
  });

/** Manually unmatch a series (drops the local match row, then repairs the cover). */
export const unmatch = (id: number) =>
  request(isUnmatchResponse, `/series/${id}/match`, {
    method: "DELETE",
  });

/** A candidate's metadata for one series, with its title choices (Edition Label kept). */
export const seriesCandidateMetadata = (
  seriesId: number,
  providerId: string,
  providerSeriesId: string,
  options?: RequestSignalOption
) =>
  requestGet(
    isSeriesCandidateMetadata,
    `/series/${seriesId}/candidates/${encodeURIComponent(providerId)}/${encodeURIComponent(providerSeriesId)}`,
    options
  );
