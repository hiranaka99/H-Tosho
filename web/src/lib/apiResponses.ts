/**
 * Guards for the replies of this app's own server, checked where
 * `api.ts` receives them. The server and this bundle share contracts, but an
 * in-app update can leave a browser running an older bundle against a newer
 * server, so a reply is checked rather than trusted.
 *
 * Guards for types declared in the shared contracts live beside those types;
 * this module covers the ones the web declares itself.
 */
import {
  anyOf,
  arrayOf,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  isStringArray,
  isStringRecord,
  isUnknown,
  literal,
  maybe,
  nullable,
  objectOf,
  optional,
  type Guard,
} from "../../../server/src/contracts/guards";
import {
  isDoujinSource,
  isEhentaiSite,
} from "../../../server/src/contracts/doujin";
import { isDownloadTask } from "../../../server/src/contracts/downloads";
import { DOUJIN_SORTS } from "../../../server/src/contracts/doujinProviders/types";
import { JOB_STATUSES } from "../../../server/src/contracts/jobs";
import { isMatchUpdate } from "../../../server/src/contracts/matchUpdates";
import { isNotificationSettings } from "../../../server/src/contracts/notifications";
import type {
  AuthStatus,
  DoujinGallery,
  DoujinProvider,
  DoujinSearchResult,
  DoujinSuggestion,
  DownloadEvent,
  DownloadedGallery,
  DownloaderSettings,
  DuplicateCheck,
  DuplicateMatch,
  HomeActivity,
  HomeMatches,
  HomeUpdates,
  Job,
  JobLog,
  KavitaLibrary,
  KavitaPerson,
  KavitaSeriesMetadata,
  KavitaSeriesView,
  KavitaTag,
  LibraryPathMapping,
  MatchCandidate,
  MatchOutcome,
  ProviderInfo,
  RecommendationFeedback,
  RecommendationSet,
  RecommendationSettings,
  SeriesMatch,
  SeriesRow,
  Settings,
} from "./api";

/** `{ ok }`, the reply of most commands. */
export const isOk = objectOf({ ok: isBoolean });
/** A queued (or already running) task. */
export const isQueuedJob = objectOf({
  id: isNumber,
  alreadyRunning: isBoolean,
});

export const isAuthStatus: Guard<AuthStatus> = objectOf({
  setupRequired: isBoolean,
  authenticated: isBoolean,
  username: nullable(isString),
});

export const isSignedIn = objectOf({
  authenticated: literal(true),
  username: isString,
});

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
  status: isString,
  providerId: maybe(isString),
  providerSeriesId: maybe(isString),
  matchScore: maybe(isNumber),
  confirmed: optional(isBoolean),
  lastSyncedAt: maybe(isString),
  dateAdded: maybe(isString),
  errorMessage: maybe(isString),
  artists: optional(isStringArray),
  tags: optional(isStringArray),
});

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

export const isProviderInfo: Guard<ProviderInfo> = objectOf({
  id: isString,
  name: isString,
  color: isString,
  helpUrl: maybe(isString),
  supportedTypes: isStringArray,
  requiresCredentials: isBoolean,
  providesFields: isStringArray,
  credentialFields: arrayOf(objectOf({ key: isString, label: isString })),
  enabled: isBoolean,
  hasCredentials: isBoolean,
  credentials: isStringRecord,
});

export const isSettings: Guard<Settings> = objectOf({
  priorities: isStringArray,
  notifications: isNotificationSettings,
  pollIntervalHours: isNumber,
  matchRefreshIntervalDays: isNumber,
  watchedSearchIntervalMinutes: isNumber,
  sendUsageData: isBoolean,
});

export const isJob: Guard<Job> = objectOf({
  id: isNumber,
  type: isString,
  payload: isRecord,
  context: optional(
    objectOf({
      series: arrayOf(objectOf({ id: isNumber, name: isString })),
      seriesCount: optional(isNumber),
      libraryId: optional(isNumber),
      libraryName: optional(isString),
    })
  ),
  status: literal(...JOB_STATUSES),
  progressCurrent: isNumber,
  progressTotal: isNumber,
  progressDetail: optional(isUnknown),
  result: isUnknown,
  errorMessage: nullable(isString),
  createdAt: isString,
  startedAt: maybe(isString),
  finishedAt: maybe(isString),
  dismissedAt: nullable(isString),
  recovery: optional(
    objectOf({
      explanation: isString,
      actions: arrayOf(objectOf({ label: isString, href: isString })),
    })
  ),
});

export const isJobLog: Guard<JobLog> = objectOf({
  id: isNumber,
  jobId: isNumber,
  level: isString,
  message: isString,
  createdAt: isString,
});

export const isMatchCandidate: Guard<MatchCandidate> = objectOf({
  providerId: isString,
  providerSeriesId: isString,
  title: isString,
  type: isString,
  year: optional(isNumber),
  coverUrl: optional(isString),
  summary: optional(isString),
  score: isNumber,
});

export const isMatchOutcome: Guard<MatchOutcome> = objectOf({
  matched: isBoolean,
  best: maybe(isMatchCandidate),
  candidates: arrayOf(isMatchCandidate),
  searchedProviders: isStringArray,
  errors: optional(isStringRecord),
});

export const isHomeMatches: Guard<HomeMatches> = objectOf({
  items: arrayOf(
    objectOf({
      seriesId: isNumber,
      name: isString,
      libraryId: isNumber,
      libraryName: isString,
      cover: nullable(isString),
      checkedAt: isString,
      candidate: isMatchCandidate,
    })
  ),
  configured: isBoolean,
  scan: nullable(isJob),
});

export const isHomeUpdates: Guard<HomeUpdates> = objectOf({
  items: arrayOf(isMatchUpdate),
  configured: isBoolean,
  refresh: nullable(isJob),
});

export const isHomeActivity: Guard<HomeActivity> = objectOf({
  id: isString,
  title: isString,
  action: isString,
  createdAt: isString,
  href: isString,
  detail: maybe(isString),
});

export const isDoujinProvider: Guard<DoujinProvider> = objectOf({
  id: isDoujinSource,
  name: isString,
  color: isString,
  sorts: optional(
    arrayOf(objectOf({ value: literal(...DOUJIN_SORTS), label: isString }))
  ),
  paging: optional(literal("offset", "cursor")),
  site: optional(isEhentaiSite),
  displayName: optional(isString),
});

const doujinSearchResultFields = {
  source: isDoujinSource,
  galleryId: isString,
  title: isString,
  coverUrl: maybe(isString),
  tags: isStringArray,
  artists: isStringArray,
  language: maybe(isString),
  pageCount: maybe(isNumber),
  uploadedAt: maybe(isString),
  url: optional(isString),
};
export const isDoujinSearchResult: Guard<DoujinSearchResult> = objectOf(
  doujinSearchResultFields
);

/** A search page; older servers answered with the bare list. */
export const isDoujinSearchPage = anyOf(
  objectOf({ items: arrayOf(isDoujinSearchResult), total: isNumber }),
  arrayOf(isDoujinSearchResult)
);

export const isDoujinSuggestion: Guard<DoujinSuggestion> = objectOf({
  source: isDoujinSource,
  type: isString,
  name: isString,
  count: optional(isNumber),
  filter: optional(isString),
  url: optional(isString),
});

const optionalTexts = optional(isStringArray);
export const isDoujinGallery: Guard<DoujinGallery> = objectOf({
  source: isDoujinSource,
  galleryId: isString,
  title: isString,
  coverUrl: maybe(isString),
  language: maybe(isString),
  series: maybe(isString),
  artists: isStringArray,
  tags: isStringArray,
  tagNamespaces: optional(arrayOf(nullable(isString))),
  groups: optionalTexts,
  characters: optionalTexts,
  parodies: optionalTexts,
  titleAlt: optional(isString),
  genres: optionalTexts,
  pageCount: isNumber,
  previewPages: isStringArray,
  previewFallbacks: optional(arrayOf(nullable(isString))),
  url: optional(isString),
  uploadedAt: maybe(isString),
});

export const isLibraryPathMapping: Guard<LibraryPathMapping> = objectOf({
  kavitaPath: isString,
  localPath: isString,
});

export const isDownloaderSettings: Guard<DownloaderSettings> = objectOf({
  downloadDirectory: isString,
  libraryPathMappings: optional(arrayOf(isLibraryPathMapping)),
  format: literal("cbz", "folder"),
  maxConcurrentDownloads: isNumber,
  maxImageConcurrency: isNumber,
  requestDelayMs: isNumber,
  autoSyncKavita: isBoolean,
  nhentaiApiKey: isString,
  nhentaiBannedTags: isStringArray,
  hitomiBannedTags: isStringArray,
  ehentaiBannedTags: isStringArray,
});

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

export const isRecommendationSet: Guard<RecommendationSet> = objectOf({
  date: isString,
  generatedAt: isString,
  mode: literal("library", "mixed", "popular"),
  profile: objectOf({
    artists: isStringArray,
    tags: isStringArray,
    series: isStringArray,
    language: nullable(isString),
  }),
  items: arrayOf(
    objectOf({ ...doujinSearchResultFields, reasons: isStringArray })
  ),
  repeatedCount: isNumber,
  degradedReason: nullable(
    literal("same-day-pool-exhausted", "insufficient-eligible")
  ),
  ownedKeys: isStringArray,
  dismissedKeys: isStringArray,
});

export const isRecommendationSettings: Guard<RecommendationSettings> = objectOf(
  { excludedLibraryIds: arrayOf(isNumber) }
);

export const isRecommendationFeedback: Guard<RecommendationFeedback> = objectOf(
  {
    liked: arrayOf(isDoujinSearchResult),
    mutedArtists: isStringArray,
    mutedTags: optional(isStringArray),
  }
);

/** One frame of the download SSE stream. */
export const isDownloadEvent: Guard<DownloadEvent> = anyOf(
  objectOf({ type: literal("snapshot"), tasks: arrayOf(isDownloadTask) }),
  objectOf({ type: literal("task"), task: isDownloadTask }),
  objectOf({ type: literal("removed"), ids: arrayOf(isNumber) })
);
