import {
  arrayOf,
  isBoolean,
  isNumber,
  isString,
  isStringArray,
  isStringRecord,
  maybe,
  nullable,
  objectOf,
  optional,
  type Guard,
} from "../../../../../server/src/contracts/guards";
import {
  isSeriesCandidateMetadata,
  isSeriesMetadata,
} from "../../../../../server/src/contracts/providerResults";
import type {
  SeriesMatch,
  KavitaTag,
  KavitaPerson,
  KavitaSeriesMetadata,
  KavitaSeriesView,
  MatchOutcome,
} from "../series";
import { isMatchCandidate } from "./matchCandidate";

export const isSeriesMatch: Guard<SeriesMatch> = objectOf({
  id: optional(isNumber),
  kavitaSeriesId: isNumber,
  status: isString,
  providerId: maybe(isString),
  providerSeriesId: maybe(isString),
  matchScore: maybe(isNumber),
  confirmed: optional(isBoolean),
  metadataJson: maybe(isString),
  errorMessage: maybe(isString),
  lastSyncedAt: maybe(isString),
});

const isKavitaTag: Guard<KavitaTag> = objectOf({
  id: isNumber,
  title: nullable(isString),
});
const isKavitaPerson: Guard<KavitaPerson> = objectOf({
  id: isNumber,
  name: nullable(isString),
});
const tags = optional(nullable(arrayOf(isKavitaTag)));
const people = optional(nullable(arrayOf(isKavitaPerson)));

/** Kavita's own metadata DTO, passed through: each field is checked when Kavita sent it. */
export const isKavitaSeriesMetadata: Guard<KavitaSeriesMetadata> = objectOf({
  summary: optional(nullable(isString)),
  genres: tags,
  tags,
  writers: people,
  coverArtists: people,
  publishers: people,
  pencillers: people,
  imprints: people,
  ageRating: optional(isNumber),
  releaseYear: optional(isNumber),
  language: optional(nullable(isString)),
  publicationStatus: optional(isNumber),
  webLinks: optional(nullable(isString)),
});

export const isKavitaSeriesView: Guard<KavitaSeriesView> = objectOf({
  id: isNumber,
  libraryId: isNumber,
  name: isString,
  slug: isString,
  bookCount: isNumber,
  cover: optional(isString),
});

export const isMatchOutcome: Guard<MatchOutcome> = objectOf({
  matched: isBoolean,
  best: maybe(isMatchCandidate),
  candidates: arrayOf(isMatchCandidate),
  searchedProviders: isStringArray,
  errors: optional(isStringRecord),
});

export const isSeriesDetailReply = objectOf({
  series: isKavitaSeriesView,
  match: nullable(isSeriesMatch),
  metadata: nullable(isSeriesMetadata),
  kavita: nullable(isKavitaSeriesMetadata),
});
export const isAppliedCoverReply = objectOf({
  coverUrl: nullable(isString),
  volumeCoverUrls: nullable(isStringArray),
});
export const isManualMatchReply = objectOf({
  candidate: isMatchCandidate,
  preview: isSeriesCandidateMetadata,
});
