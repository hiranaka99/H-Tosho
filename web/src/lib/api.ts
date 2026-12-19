import type {
  JobType,
  JobPayloads,
  JobStatus,
} from "../../../server/src/contracts/jobs";
import type { ArtistProviderId } from "../../../server/src/contracts/artists";
import { isCoverRepairOutcome } from "../../../server/src/contracts/coverRepair";
import { isUnmatchResponse } from "../../../server/src/contracts/unmatch";
import { isSeriesVolumeCovers } from "../../../server/src/contracts/volumeCovers";
import type { RestorePreviewRequest } from "../../../server/src/contracts/metadataRestore";
import type {
  FollowingFeedOptions,
  WatchedGalleryFeed,
  SuggestedFollow,
  WatchedSearchPatch,
  WatchedSearchFolderPatch,
} from "../../../server/src/contracts/following";
import type {
  MatchUpdate,
  MatchUpdateChange,
} from "../../../server/src/contracts/matchUpdates";
export type { SuggestedFollow, MatchUpdate, MatchUpdateChange };
import type { MergeProtectionRequest } from "../../../server/src/contracts/mergeProtection";
import type { NotificationSettings } from "../../../server/src/contracts/notifications";
export type {
  ArtistProviderId,
  ProviderArtist,
  ArtistSearchPage,
  ArtistWorksPage,
} from "../../../server/src/contracts/artists";
export type {
  DoujinSource,
  EhentaiSite,
} from "../../../server/src/contracts/doujin";
export type {
  PublicDoujinSearchResult,
  GalleryVariant,
  ProviderSearchStatus,
  ProviderLaneStatus,
  UnifiedSearchEntry,
  UnifiedSearchPage,
  UnifiedSearchProgress,
} from "../../../server/src/contracts/doujin";
import type {
  DoujinSource,
  EhentaiSite,
  UnifiedSearchPage,
  UnifiedSearchProgress,
} from "../../../server/src/contracts/doujin";
import type {
  EhentaiAccountView,
  EhentaiSessionInput,
  EhentaiSiteAccess,
} from "../../../server/src/contracts/ehentai";
export type { EhentaiAccountView, EhentaiSessionInput, EhentaiSiteAccess };
export type {
  AppUpdateStatus,
  DockerReplacementReason,
  DockerReplacementReasonCode,
  DockerUpdateGuidance,
  InstallMode,
  UpdateJobPhase,
  UpdateProgress,
  UpdateReleaseInfo,
} from "../../../server/src/contracts/appUpdate";
// Typed client for the H-Tosho REST API.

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

export interface SeriesRow {
  id: number;
  libraryId?: number;
  libraryName?: string;
  name: string;
  slug?: string;
  bookCount?: number;
  /** Total page count across the series' chapters (Kavita-tracked). */
  pageCount?: number | null;
  cover?: string | null;
  status: string;
  providerId?: string | null;
  providerSeriesId?: string | null;
  matchScore?: number | null;
  /** A user explicitly accepted this candidate. */
  confirmed?: boolean;
  lastSyncedAt?: string | null;
  /** When the series was added to Kavita (Kavita's series creation date). */
  dateAdded?: string | null;
  errorMessage?: string | null;
  /** Provider artist names from the stored match metadata (empty when unmatched or unknown). */
  artists?: string[];
  /** Saved Kavita tags, with stored match tags as a fallback if metadata is unavailable. */
  tags?: string[];
}

/** Local match row for a Kavita series (server `series_matches` table). */
export interface SeriesMatch {
  id?: number;
  kavitaSeriesId: number;
  /** unmatched | matched | syncing | failed */
  status: string;
  providerId?: string | null;
  providerSeriesId?: string | null;
  matchScore?: number | null;
  /** A user explicitly accepted this candidate. */
  confirmed?: boolean;
  metadataJson?: string | null;
  errorMessage?: string | null;
  lastSyncedAt?: string | null;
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

export interface ProviderInfo {
  id: string;
  name: string;
  color: string;
  helpUrl?: string | null;
  supportedTypes: string[];
  requiresCredentials: boolean;
  providesFields: string[];
  credentialFields: { key: string; label: string }[];
  enabled: boolean;
  hasCredentials: boolean;
  credentials: Record<string, string>;
}

export interface Settings {
  priorities: string[];
  notifications: NotificationSettings;
  pollIntervalHours: number;
  /** Days between scheduled provider refreshes of matched series; 0 = off. */
  matchRefreshIntervalDays: number;
  watchedSearchIntervalMinutes: number;
  /** Send the anonymous usage report once a day. On unless the user turns it off. */
  sendUsageData: boolean;
}

export interface Job {
  id: number;
  type: string;
  payload: Record<string, unknown>;
  context?: {
    /** The affected series, or a sample of them when `seriesCount` is larger. */
    series: { id: number; name: string }[];
    /** How many series the Task affects, sent when `series` is only a sample. */
    seriesCount?: number;
    libraryId?: number;
    libraryName?: string;
  };
  status: JobStatus;
  progressCurrent: number;
  progressTotal: number;
  /**
   * Progress in more detail than the pair above, in a shape the Task's type
   * defines; kept as last reported, whichever way the Task settles.
   */
  progressDetail?: unknown;
  /** Arbitrary JSON summary stored by the job executor (often an object). */
  result: unknown;
  errorMessage: string | null;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  /** When the user dismissed this task from Needs attention (UTC ISO-8601). */
  dismissedAt: string | null;
  recovery?: {
    explanation: string;
    actions: { label: string; href: string }[];
  };
}

export interface JobLog {
  id: number;
  jobId: number;
  level: string;
  message: string;
  createdAt: string;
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

export type { SeriesMetadata } from "../../../server/src/providers/types";

/** A scored match candidate (mirrors the server's CandidateMatch). */
export interface MatchCandidate extends SearchResult {
  score: number;
}

export interface MatchOutcome {
  matched: boolean;
  /** The top candidate; null when no provider found one. */
  best?: MatchCandidate | null;
  candidates: MatchCandidate[];
  /** Providers that were actually consulted, in evaluation order. */
  searchedProviders: string[];
  /** Per-provider search failures (providerId -> message), when a provider was enabled but errored. */
  errors?: Record<string, string>;
}

export interface MatchSuggestion {
  seriesId: number;
  name: string;
  libraryId: number;
  libraryName: string;
  cover: string | null;
  checkedAt: string;
  candidate: MatchCandidate;
}
export interface HomeMatches {
  items: MatchSuggestion[];
  configured: boolean;
  scan: Job | null;
}
export interface HomeUpdates {
  items: MatchUpdate[];
  configured: boolean;
  refresh: Job | null;
}
export interface HomeActivity {
  id: string;
  title: string;
  action: string;
  createdAt: string;
  href: string;
  /** First error of a failed sync. */ detail?: string | null;
}

// ---------------- Doujinshi downloader types ----------------
// DoujinSource (the registered gallery sources) is imported from the shared
// server contract so the web can never drift from the provider registry.

import type {
  DoujinSort,
  DoujinSortOption,
  UnifiedSort,
} from "../../../server/src/contracts/doujinProviders/index";
// DoujinSort is the result ordering for a source search; each descriptor lists
// the ones it offers (DoujinSortOption). UnifiedSort is the All sources menu.
export type { DoujinSort, DoujinSortOption, UnifiedSort };

export interface DoujinProvider {
  id: DoujinSource;
  name: string;
  color: string;
  /** The descriptor's sorts, with labels (the UI reads the descriptor). */
  sorts?: readonly DoujinSortOption[];
  /** Paging model: offset (hitomi/nhentai) or opaque cursor (E-Hentai). */
  paging?: "offset" | "cursor";
  /** E-Hentai only: the family site of the saved account. */
  site?: "e-hentai" | "exhentai";
  /** E-Hentai only: site-specific display name (E-Hentai vs ExHentai). */
  displayName?: string;
}

export interface DoujinSearchResult {
  source: DoujinSource;
  galleryId: string;
  title: string;
  coverUrl?: string | null;
  tags: string[];
  artists: string[];
  language?: string | null;
  pageCount?: number | null;
  /** When the gallery was uploaded/published (ISO 8601 date string). */
  uploadedAt?: string | null;
  /** Canonical gallery URL; frozen as the download origin at enqueue time. */
  url?: string;
}

export interface DoujinSuggestion {
  source: DoujinSource;
  type: string;
  name: string;
  count?: number;
  filter?: string;
  url?: string;
}

export interface DoujinGallery {
  source: DoujinSource;
  galleryId: string;
  title: string;
  coverUrl?: string | null;
  language?: string | null;
  series?: string | null;
  artists: string[];
  tags: string[];
  /** Search namespace per tag (parallel to `tags`; null = plain keyword). */
  tagNamespaces?: (string | null)[];
  /** Group/circle names. */
  groups?: string[];
  /** Character names from the gallery. */
  characters?: string[];
  /** All parody/series values the gallery is a fan work of. */
  parodies?: string[];
  /** Original-language title when the source exposes one. */
  titleAlt?: string;
  /** Legacy genres slot (Hitomi historically mapped characters here). */
  genres?: string[];
  pageCount: number;
  /** Ordered same-origin URLs for browsing the gallery before downloading. */
  previewPages: string[];
  /** Optional lower-quality or alternate rendition for each preview page. */
  previewFallbacks?: (string | null)[];
  url?: string;
  /** When the gallery was uploaded/published (ISO 8601 date string). */
  uploadedAt?: string | null;
}

export interface DownloaderSettings {
  downloadDirectory: string;
  libraryPathMappings?: LibraryPathMapping[];
  format: "cbz" | "folder";
  maxConcurrentDownloads: number;
  maxImageConcurrency: number;
  requestDelayMs: number;
  autoSyncKavita: boolean;
  nhentaiApiKey: string;
  /** Tag names to exclude from all nHentai searches (e.g. "loli", "big breasts"). */
  nhentaiBannedTags: string[];
  /** Tag names to exclude from all Hitomi searches (e.g. "loli", "artist:foo"). */
  hitomiBannedTags: string[];
  /** Tag names to exclude from all E-Hentai/ExHentai searches. */
  ehentaiBannedTags: string[];
}

export interface LibraryPathMapping {
  kavitaPath: string;
  localPath: string;
}

export type {
  DownloadStatus,
  DownloadTask,
  DownloadLibraryState,
  DownloadHistoryPage,
} from "../../../server/src/contracts/downloads";
import type { DownloadTask } from "../../../server/src/contracts/downloads";
import {
  arrayOf,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  isStringArray,
  isStringRecord,
  literal,
  maybe,
  mismatchPath,
  nullable,
  objectOf,
  optional,
  parseJson,
  recordOf,
  type Guard,
  type Guarded,
} from "../../../server/src/contracts/guards";
import {
  isDoujinSource,
  isUnifiedSearchPage,
  isUnifiedSearchStreamEvent,
} from "../../../server/src/contracts/doujin";
import { isAppUpdateStatus } from "../../../server/src/contracts/appUpdate";
import {
  isArtistSearchPage,
  isArtistWorksPage,
} from "../../../server/src/contracts/artists";
import {
  isDownloadHistoryPage,
  isDownloadLibraryState,
  isDownloadTask,
} from "../../../server/src/contracts/downloads";
import {
  isEhentaiAccountView,
  isEhentaiSiteAccess,
} from "../../../server/src/contracts/ehentai";
import {
  isBetterEditionFindPage,
  isBetterEditionLibraries,
  type BetterEditionFindRef,
  type BetterEditionFindView,
} from "../../../server/src/contracts/betterEditionSearch";
import {
  isSuggestedFollow,
  isWatchedGalleryFeed,
  isWatchedGalleryPage,
  isWatchedNewGallery,
  isWatchedSearch,
  isWatchedSearchFolder,
  isWatchedSearchSummary,
} from "../../../server/src/contracts/following";
import { isFieldPolicy } from "../../../server/src/contracts/metadata";
import {
  isMetadataHistoryDetail,
  isMetadataHistoryEntry,
} from "../../../server/src/contracts/metadataHistory";
import { isMetadataRestorePreview } from "../../../server/src/contracts/metadataRestore";
import { isMergeProtectionPreview } from "../../../server/src/contracts/mergeProtection";
import { isNotificationSettings } from "../../../server/src/contracts/notifications";
import {
  isSeriesCandidateMetadata,
  isSeriesMetadata,
} from "../../../server/src/contracts/providerResults";
import {
  isAuthStatus,
  isDoujinGallery,
  isDoujinProvider,
  isDoujinSearchPage,
  isDoujinSearchResult,
  isDoujinSuggestion,
  isDownloadedGallery,
  isDownloaderSettings,
  isDuplicateCheck,
  isHomeActivity,
  isHomeMatches,
  isHomeUpdates,
  isJob,
  isJobLog,
  isKavitaLibrary,
  isKavitaSeriesMetadata,
  isKavitaSeriesView,
  isLibraryPathMapping,
  isMatchCandidate,
  isMatchOutcome,
  isOk,
  isProviderInfo,
  isQueuedJob,
  isRecommendationFeedback,
  isRecommendationSet,
  isRecommendationSettings,
  isSeriesMatch,
  isSeriesRow,
  isSettings,
  isSignedIn,
} from "./apiResponses";

/** A single frame pushed over the download SSE stream. */
export type DownloadEvent =
  | { type: "snapshot"; tasks: DownloadTask[] }
  | { type: "task"; task: DownloadTask }
  | { type: "removed"; ids: number[] };

export interface DuplicateMatch {
  title: string;
  source: string;
  galleryId: string;
  artists: string[];
  language?: string | null;
  pageCount?: number;
  path?: string;
  taskId?: number;
  status: string;
  reasons: string[];
  confirmed?: boolean;
  /** The checked gallery is an uncensored/decensored edition of this owned copy. */
  betterEdition?: boolean;
}
export interface DuplicateReport {
  source: DoujinSource;
  galleryId: string;
  title: string;
  matches: DuplicateMatch[];
}
export interface DuplicateCheck {
  reports: DuplicateReport[];
  warnings: string[];
}

/**
 * The duplicate report a `possible-duplicate` refusal carries; `null` for any
 * other error, or a refusal whose report this bundle cannot read.
 */
export function duplicateCheckOf(error: unknown): DuplicateCheck | null {
  return error instanceof ApiError &&
    error.message === "possible-duplicate" &&
    isDuplicateCheck(error.details)
    ? error.details
    : null;
}

/** A gallery with a completed download task (duplicate-download guard). */
export interface DownloadedGallery {
  source: DoujinSource;
  galleryId: string;
  title: string | null;
  finishedAt: string | null;
}

/** One pick in a daily recommendation set (a search result plus why it matched). */
export interface RecommendationItem extends DoujinSearchResult {
  /** Human-readable profile terms that matched this gallery, e.g. ["artist konboi", "tag solo"]. */
  reasons: string[];
}

/** The day's recommendation set (cached server-side per local date). */
export interface RecommendationSet {
  date: string;
  generatedAt: string;
  /** Whether picks came from taste matches, popularity, or both. */
  mode: "library" | "mixed" | "popular";
  profile: {
    artists: string[];
    tags: string[];
    series: string[];
    language: string | null;
  };
  items: RecommendationItem[];
  /** Number of least-recently-shown picks reused to keep the panel full. */
  repeatedCount: number;
  degradedReason: "same-day-pool-exhausted" | "insufficient-eligible" | null;
  /** Keys (`source:galleryId`) of every owned gallery — drives the owned badges. */
  ownedKeys: string[];
  /** Keys (`source:galleryId`) permanently excluded by recommendation feedback. */
  dismissedKeys: string[];
}

export interface RecommendationSettings {
  /** Kavita library ids excluded from the recommendation profile. */
  excludedLibraryIds: number[];
}

export interface RecommendationFeedback {
  liked: DoujinSearchResult[];
  mutedArtists: string[];
  mutedTags?: string[];
}
export interface FeedbackRequest {
  action:
    | "like"
    | "unlike"
    | "mute-artist"
    | "unmute-artist"
    | "mute-tag"
    | "unmute-tag";
  source: DoujinSource;
  galleryId: string;
  artist?: string;
  tag?: string;
}

declare global {
  interface Window {
    htoshoAuthPromise?: Promise<Response> | null;
  }
  var htoshoAuthPromise: Promise<Response> | null | undefined;
}

export interface AuthStatus {
  setupRequired: boolean;
  authenticated: boolean;
  username: string | null;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly details: Record<string, unknown>,
    public readonly status: number
  ) {
    super(message);
  }
}
async function apiError(res: Response): Promise<ApiError> {
  let message = `HTTP ${res.status}`;
  let details: Record<string, unknown> = {};
  try {
    const body: unknown = await res.json();
    if (isRecord(body)) {
      details = body;
      if (typeof details.error === "string" && details.error)
        message = details.error;
    }
  } catch {
    /* ignore */
  }
  return new ApiError(message, details, res.status);
}

const UNIFIED_SEARCH_PATH = "/doujin/search/unified";

/** Start a unified search that reports each provider as it answers. Resolves
 *  with the complete first page; `onProgress` sees the partial cards first.
 *  The server may answer with a plain JSON page when nothing streamed. */
async function unifiedSearchStream(
  query: string,
  sort: UnifiedSort,
  onProgress: (progress: UnifiedSearchProgress) => void,
  signal?: AbortSignal
): Promise<UnifiedSearchPage> {
  const res = await fetch(`/api${UNIFIED_SEARCH_PATH}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, sort, stream: true }),
    signal,
  });
  if (res.status === 401)
    window.dispatchEvent(new Event("htosho:unauthorized"));
  if (!res.ok) throw await apiError(res);
  if (!res.headers.get("content-type")?.includes("ndjson") || !res.body) {
    const body: unknown = await res.json();
    return checkedReply(
      UNIFIED_SEARCH_PATH,
      isUnifiedSearchPage,
      body,
      res.status
    );
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffered += value ?? "";
    const lines = buffered.split("\n");
    buffered = done ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = checkedReply(
        UNIFIED_SEARCH_PATH,
        isUnifiedSearchStreamEvent,
        parseJson(line),
        res.status
      );
      if (event.type === "progress") onProgress(event);
      else if (event.type === "page") return event.page;
      else
        throw new ApiError(
          event.error,
          { error: event.error, ...(event.kind ? { kind: event.kind } : {}) },
          event.status
        );
    }
    if (done)
      throw new ApiError(
        "The search ended before every source answered. Try again.",
        {},
        502
      );
  }
}

/**
 * Narrow a reply body with `guard`. A body that fails it means the server and
 * this bundle disagree on the contract, so it fails as an `ApiError` naming
 * the mismatching field.
 */
function checkedReply<T>(
  path: string,
  guard: Guard<T>,
  body: unknown,
  status: number
): T {
  if (guard(body)) return body;
  const field = mismatchPath(guard, body);
  throw new ApiError(
    "The server sent an unexpected response. Reload the page if H-Tosho was just updated.",
    { path, ...(field ? { field } : {}) },
    status
  );
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface GetRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  suppressUnauthorized?: boolean;
}

export type RequestSignalOption = AbortSignal | GetRequestOptions;

function normalizeGetOptions(options?: RequestSignalOption): GetRequestOptions {
  if (!options) return {};
  if (options instanceof AbortSignal) return { signal: options };
  return options;
}

function composeGetSignal(
  callerSignal?: AbortSignal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): AbortSignal | undefined {
  callerSignal?.throwIfAborted();
  if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) return callerSignal;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal
    ? AbortSignal.any([timeoutSignal, callerSignal])
    : timeoutSignal;
}

interface InternalRequestInit extends RequestInit {
  suppressUnauthorized?: boolean;
}

function parseJsonReply<T>(
  guard: Guard<T>,
  path: string,
  res: Response,
  suppressUnauthorized?: boolean
): Promise<T> {
  if (
    res.status === 401 &&
    !suppressUnauthorized &&
    !path.startsWith("/auth/") &&
    typeof window !== "undefined"
  ) {
    window.dispatchEvent(new Event("htosho:unauthorized"));
  }
  return (async () => {
    if (!res.ok) throw await apiError(res);
    const body: unknown = await res.json();
    return checkedReply(path, guard, body, res.status);
  })();
}

async function request<T>(
  guard: Guard<T>,
  path: string,
  init: InternalRequestInit = {}
): Promise<T> {
  const { suppressUnauthorized, ...fetchInit } = init;
  const headers = new Headers(fetchInit.headers);
  if (
    fetchInit.body !== undefined &&
    !(fetchInit.body instanceof FormData) &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch("/api" + path, {
    ...fetchInit,
    credentials: "same-origin",
    headers,
  });
  return parseJsonReply(guard, path, res, suppressUnauthorized);
}

function requestGet<T>(
  guard: Guard<T>,
  path: string,
  options?: RequestSignalOption
): Promise<T> {
  const opts = normalizeGetOptions(options);
  return request(guard, path, {
    signal: composeGetSignal(opts.signal, opts.timeoutMs),
    suppressUnauthorized: opts.suppressUnauthorized,
  });
}

const isMetadataHistoryPage = objectOf({
  items: arrayOf(isMetadataHistoryEntry),
  nextCursor: nullable(isNumber),
});
const isIdReply = objectOf({ id: isNumber });
const isHomeActivityList = arrayOf(isHomeActivity);
const isSuggestedFollowsReply = objectOf({ items: arrayOf(isSuggestedFollow) });
const isVersionReply = objectOf({ version: nullable(isString) });
const isLoggedOutReply = objectOf({ authenticated: literal(false) });
const isKavitaStatusReply = objectOf({
  configured: isBoolean,
  baseUrl: optional(isString),
  hasApiKey: optional(isBoolean),
  version: maybe(isString),
  apiVersion: optional(isString),
  error: maybe(isString),
});
export type KavitaStatus = Guarded<typeof isKavitaStatusReply>;
const isSaveConnectionReply = objectOf({
  saved: isBoolean,
  connected: isBoolean,
  test: isString,
  canRestore: isBoolean,
  /** The saved server's version and test error; the server's status cache already holds them. */
  version: maybe(isString),
  error: maybe(isString),
  /** The address the save replaced: blank when none was saved. */
  previousBaseUrl: isString,
});
export type SaveConnectionReply = Guarded<typeof isSaveConnectionReply>;
const isTestConnectionReply = objectOf({
  connected: isBoolean,
  test: isString,
});
const isRestoreConnectionReply = objectOf({
  restored: isBoolean,
  baseUrl: isString,
});
const isKavitaLibraryList = arrayOf(isKavitaLibrary);
const isSeriesRowList = arrayOf(isSeriesRow);
const isLibraryOverrideReply = objectOf({
  libraryId: isNumber,
  priority: isStringArray,
  autoMatch: isBoolean,
});
const isSeriesDetailReply = objectOf({
  series: isKavitaSeriesView,
  match: nullable(isSeriesMatch),
  metadata: nullable(isSeriesMetadata),
  kavita: nullable(isKavitaSeriesMetadata),
});
const isAppliedCoverReply = objectOf({
  coverUrl: nullable(isString),
  volumeCoverUrls: nullable(isStringArray),
});
const isManualMatchReply = objectOf({
  candidate: isMatchCandidate,
  preview: isSeriesCandidateMetadata,
});
const isLowConfidenceReply = objectOf({
  count: isNumber,
  threshold: isNumber,
});
const isWatchedSearchList = arrayOf(isWatchedSearch);
const isWatchedSearchSummaryList = arrayOf(isWatchedSearchSummary);
const isWatchedSearchFolderList = arrayOf(isWatchedSearchFolder);
const isWatchedCheckStartReply = objectOf({
  id: isNumber,
  alreadyRunning: optional(isBoolean),
});
const isNullableJob = nullable(isJob);
const isCountReply = objectOf({ count: isNumber });
const isWatchedNewGalleryList = arrayOf(isWatchedNewGallery);
const isSaveRecommendationFeedbackReply = objectOf({
  feedback: isRecommendationFeedback,
  recommendations: isRecommendationSet,
});
const isRecommendationLibraryItem = objectOf({
  id: isNumber,
  name: isString,
});
const isRecommendationLibraryList = arrayOf(isRecommendationLibraryItem);
const isProviderInfoList = arrayOf(isProviderInfo);
const isSaveProviderReply = objectOf({
  ok: isBoolean,
  provider: isProviderInfo,
});
const isTestProviderReply = objectOf({
  ok: isBoolean,
  error: optional(isString),
});
const isSaveNotificationsReply = objectOf({
  ok: isBoolean,
  notifications: isNotificationSettings,
});
const isTestNotificationsReply = objectOf({ discord: isString });
const isJobList = arrayOf(isJob);
const isJobLogList = arrayOf(isJobLog);
const isJobDetailReply = objectOf({ job: isJob, logs: isJobLogList });
const isRetryJobReply = objectOf({ ok: isBoolean, id: isNumber });
const isDismissJobReply = objectOf({ ok: isBoolean, dismissedAt: isString });
const isDismissedCountReply = objectOf({ dismissed: isNumber });
const isRemovedCountReply = objectOf({ removed: isNumber });
const isSaveDownloaderSettingsReply = objectOf({
  ok: isBoolean,
  settings: isDownloaderSettings,
});
const isLibraryPathMappingList = arrayOf(isLibraryPathMapping);
const isSaveLibraryPathMappingsReply = objectOf({
  libraryPathMappings: isLibraryPathMappingList,
});
const isTestEhentaiAccountReply = objectOf({
  eHentai: isEhentaiSiteAccess,
  exHentai: isEhentaiSiteAccess,
  testedAt: isString,
  saved: isBoolean,
});
const isDoujinProviderList = arrayOf(isDoujinProvider);
const isDoujinSearchResultList = arrayOf(isDoujinSearchResult);
const isDoujinSuggestionList = arrayOf(isDoujinSuggestion);
const isStartDownloadReply = objectOf({ id: isNumber, status: isString });
const isStartMergedDownloadItem = objectOf({
  source: isDoujinSource,
  galleryId: isString,
  id: optional(isNumber),
  error: optional(isString),
});
const isStartMergedDownloadsReply = objectOf({
  items: arrayOf(isStartMergedDownloadItem),
});
const isDownloadTaskList = arrayOf(isDownloadTask);
const isDownloadLibraryRecord = recordOf(isDownloadLibraryState);
const isDownloadedGalleryList = arrayOf(isDownloadedGallery);
const isFilesReply = objectOf({ files: isStringArray });
/** `ids`: the downloads the server changed; it leaves the others alone. */
const isBulkDownloadActionReply = objectOf({
  ok: isBoolean,
  count: isNumber,
  ids: maybe(arrayOf(isNumber)),
});
const isClearDownloadsReply = objectOf({ ok: isBoolean, removed: isNumber });
const isCbzRootsReply = objectOf({ roots: isStringArray });
const isCbzBrowseReply = objectOf({
  path: isString,
  parent: nullable(isString),
  dirs: isStringArray,
  files: isStringArray,
});
const isCbzComicInfoReply = objectOf({
  path: isString,
  hasEntry: isBoolean,
  fields: isStringRecord,
  order: isStringArray,
  raw: nullable(isString),
});
const isCbzSeriesFilesReply = objectOf({
  seriesId: isNumber,
  name: isString,
  dir: nullable(isString),
  reason: nullable(isString),
  files: isStringArray,
  chapterNumbers: isStringRecord,
  firstImages: optional(nullable(isStringArray)),
});
const isCbzImagesReply = objectOf({ path: isString, images: isStringArray });

export const api = {
  metadataHistory: (
    id: number,
    cursor?: number,
    options?: RequestSignalOption
  ) =>
    requestGet(
      isMetadataHistoryPage,
      `/series/${id}/metadata-history${cursor ? `?cursor=${cursor}` : ""}`,
      options
    ),
  metadataHistoryDetail: (
    id: number,
    operationId: string,
    options?: RequestSignalOption
  ) =>
    requestGet(
      isMetadataHistoryDetail,
      `/series/${id}/metadata-history/${encodeURIComponent(operationId)}`,
      options
    ),
  metadataRestorePreview: (
    id: number,
    operationId: string,
    body: RestorePreviewRequest
  ) =>
    request(
      isMetadataRestorePreview,
      `/series/${id}/metadata-history/${encodeURIComponent(operationId)}/restore-preview`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  restoreMetadata: (
    id: number,
    body: {
      previewId: string;
      idempotencyKey: string;
      acceptCoverConversion?: boolean;
    }
  ) =>
    request(isIdReply, `/series/${id}/metadata-restore`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  fieldPolicy: (id: number, options?: RequestSignalOption) =>
    requestGet(isFieldPolicy, `/series/${id}/field-locks`, options),
  saveFieldPolicy: (
    id: number,
    body: {
      lockedFields: import("../../../server/src/contracts/metadata").ProtectedField[];
      expectedRevision: number;
    }
  ) =>
    request(isFieldPolicy, `/series/${id}/field-locks`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  mergeProtectionPreview: (body: MergeProtectionRequest) =>
    request(isMergeProtectionPreview, "/merge-protection/preview", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  homeMatches: (options?: RequestSignalOption) =>
    requestGet(isHomeMatches, "/home/matches", options),
  scanMatchable: () =>
    request(isQueuedJob, "/home/matches/scan", {
      method: "POST",
    }),
  rejectMatchCandidate: (item: MatchSuggestion) =>
    request(isOk, `/home/matches/${item.seriesId}/reject`, {
      method: "POST",
      body: JSON.stringify({
        providerId: item.candidate.providerId,
        providerSeriesId: item.candidate.providerSeriesId,
      }),
    }),
  restoreMatchCandidate: (item: MatchSuggestion) =>
    request(isOk, `/home/matches/${item.seriesId}/reject`, {
      method: "DELETE",
      body: JSON.stringify({
        providerId: item.candidate.providerId,
        providerSeriesId: item.candidate.providerSeriesId,
      }),
    }),
  homeActivity: (options?: RequestSignalOption) =>
    requestGet(isHomeActivityList, "/home/activity", options),
  homeUpdates: (options?: RequestSignalOption) =>
    requestGet(isHomeUpdates, "/home/updates", options),
  refreshMatchedSeries: () =>
    request(isQueuedJob, "/home/updates/refresh", {
      method: "POST",
    }),
  dismissMatchUpdate: (seriesId: number, dismissed: boolean) =>
    request(isOk, `/home/updates/${seriesId}/dismiss`, {
      method: dismissed ? "POST" : "DELETE",
    }),
  suggestedFollows: (options?: RequestSignalOption) =>
    requestGet(
      isSuggestedFollowsReply,
      "/watched-searches/suggestions",
      options
    ),
  followSuggestedArtist: (artist: string, source: DoujinSource) =>
    request(isWatchedSearch, "/watched-searches/suggestions/follow", {
      method: "POST",
      body: JSON.stringify({ artist, source }),
    }),
  dismissSuggestedFollow: (artist: string, dismissed: boolean) =>
    request(isOk, "/watched-searches/suggestions/dismiss", {
      method: "POST",
      body: JSON.stringify({ artist, dismissed }),
    }),
  authStatus: async (options?: RequestSignalOption): Promise<AuthStatus> => {
    const opts = normalizeGetOptions(options);
    opts.signal?.throwIfAborted();
    const pending =
      globalThis.htoshoAuthPromise ??
      (typeof window !== "undefined" ? window.htoshoAuthPromise : undefined);
    if (pending) {
      Reflect.deleteProperty(globalThis, "htoshoAuthPromise");
      if (typeof window !== "undefined") {
        Reflect.deleteProperty(window, "htoshoAuthPromise");
      }
      try {
        const res = await pending;
        if (!res.ok) throw await apiError(res);
        const body: unknown = await res.json();
        return checkedReply("/auth/status", isAuthStatus, body, res.status);
      } catch (error) {
        if (error instanceof ApiError) throw error;
      }
    }
    return requestGet(isAuthStatus, "/auth/status", options);
  },
  version: (options?: RequestSignalOption) =>
    requestGet(isVersionReply, "/version", options),
  appUpdateStatus: (options?: RequestSignalOption) =>
    requestGet(isAppUpdateStatus, "/app-update/status", options),
  checkAppUpdate: () =>
    request(isAppUpdateStatus, "/app-update/check", { method: "POST" }),
  applyAppUpdate: (targetVersion: string) =>
    request(isAppUpdateStatus, "/app-update/apply", {
      method: "POST",
      body: JSON.stringify({ targetVersion }),
    }),
  dismissUpdateRollback: () =>
    request(isOk, "/app-update/dismiss-rollback", {
      method: "POST",
    }),
  setup: (username: string, password: string) =>
    request(isSignedIn, "/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  login: (username: string, password: string) =>
    request(isSignedIn, "/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  logout: () =>
    request(isLoggedOutReply, "/auth/logout", {
      method: "POST",
    }),
  changeCredentials: (
    currentPassword: string,
    username: string,
    password: string
  ) =>
    request(isSignedIn, "/auth/credentials", {
      method: "PUT",
      body: JSON.stringify({ currentPassword, username, password }),
    }),
  kavitaStatus: (options?: RequestSignalOption) =>
    requestGet(isKavitaStatusReply, "/kavita/status", options),
  saveConnection: (conn: KavitaConnection) =>
    request(isSaveConnectionReply, "/kavita/connection", {
      method: "POST",
      body: JSON.stringify(conn),
    }),
  testConnection: (conn: Partial<KavitaConnection>) =>
    request(isTestConnectionReply, "/kavita/connection/test", {
      method: "POST",
      body: JSON.stringify(conn),
    }),
  restoreConnection: () =>
    request(isRestoreConnectionReply, "/kavita/connection/restore", {
      method: "POST",
    }),
  libraries: (options?: RequestSignalOption) =>
    requestGet(isKavitaLibraryList, "/kavita/libraries", options),
  librarySeries: (libraryId: number, options?: RequestSignalOption) =>
    requestGet(
      isSeriesRowList,
      `/kavita/libraries/${libraryId}/series`,
      options
    ),
  libraryOverride: (id: number, options?: RequestSignalOption) =>
    requestGet(isLibraryOverrideReply, `/libraries/${id}/override`, options),
  saveLibraryOverride: (
    id: number,
    patch: Partial<
      Omit<{ priority: string[]; autoMatch: boolean }, "libraryId">
    >
  ) =>
    request(isOk, `/libraries/${id}/override`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),

  series: (id: number, options?: RequestSignalOption) =>
    requestGet(isSeriesDetailReply, `/series/${id}`, options),
  /** Provider covers H-Tosho last applied to this series, when still current. */
  appliedCover: (id: number, options?: RequestSignalOption) =>
    requestGet(isAppliedCoverReply, `/series/${id}/applied-cover`, options),
  /** Kavita's volumes, and the volume covers last applied from this candidate (null when it never was). */
  volumeCovers: (
    id: number,
    providerId: string,
    providerSeriesId: string,
    options?: RequestSignalOption
  ) =>
    requestGet(
      isSeriesVolumeCovers,
      `/series/${id}/volume-covers?${new URLSearchParams({ providerId, providerSeriesId })}`,
      options
    ),
  identify: (id: number, options?: RequestSignalOption) =>
    requestGet(isMatchOutcome, `/series/${id}/identify`, options),
  providerArtists: (
    provider: ArtistProviderId,
    query: string,
    page: number,
    options?: RequestSignalOption
  ) =>
    requestGet(
      isArtistSearchPage,
      `/providers/${provider}/artists?${new URLSearchParams({ query, page: String(page) })}`,
      options
    ),
  artistWorks: (
    provider: ArtistProviderId,
    artistId: string,
    page: number,
    options?: RequestSignalOption
  ) =>
    requestGet(
      isArtistWorksPage,
      `/providers/${provider}/artists/${encodeURIComponent(artistId)}/works?page=${page}`,
      options
    ),
  manualMatch: (id: number, url: string) =>
    request(isManualMatchReply, `/series/${id}/manual-match`, {
      method: "POST",
      body: JSON.stringify({ url }),
    }),
  /** Queue Apply & Sync as a background job (the Kavita scan wait can take minutes). */
  apply: (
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
    }),
  /** "Use first page": restore a missing series cover in Kavita. */
  repairSeriesCover: (id: number) =>
    request(isCoverRepairOutcome, `/series/${id}/cover-repair`, {
      method: "POST",
    }),
  /** Manually unmatch a series (drops the local match row, then repairs the cover). */
  unmatch: (id: number) =>
    request(isUnmatchResponse, `/series/${id}/match`, {
      method: "DELETE",
    }),
  /** Matched series whose confidence is below the review threshold (local DB only). */
  lowConfidenceCount: (options?: RequestSignalOption) =>
    requestGet(isLowConfidenceReply, "/series/low-confidence", options),
  reviewSeries: (options?: RequestSignalOption) =>
    requestGet(isSeriesRowList, "/series/needs-review", options),
  watchedSearches: (options?: RequestSignalOption) =>
    requestGet(isWatchedSearchList, "/watched-searches", options),
  /** Every watch without its latest finds: a fraction of the full listing's size. */
  watchedSearchSummaries: (options?: RequestSignalOption) =>
    requestGet(
      isWatchedSearchSummaryList,
      "/watched-searches?includeResults=false",
      options
    ),
  addWatchedSearch: (source: DoujinSource, query: string) =>
    request(isWatchedSearch, "/watched-searches", {
      method: "POST",
      body: JSON.stringify({ source, query }),
    }),
  updateWatchedSearch: (id: number, patch: WatchedSearchPatch) =>
    request(isWatchedSearch, `/watched-searches/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  removeWatchedSearch: (id: number, expectedRevision: number) =>
    request(isOk, `/watched-searches/${id}`, {
      method: "DELETE",
      body: JSON.stringify({ expectedRevision }),
    }),
  watchedSearchFolders: (options?: RequestSignalOption) =>
    requestGet(isWatchedSearchFolderList, "/watched-search-folders", options),
  addWatchedSearchFolder: (name: string) =>
    request(isWatchedSearchFolder, "/watched-search-folders", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  updateWatchedSearchFolder: (id: number, patch: WatchedSearchFolderPatch) =>
    request(isWatchedSearchFolder, `/watched-search-folders/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  removeWatchedSearchFolder: (id: number, expectedRevision: number) =>
    request(isOk, `/watched-search-folders/${id}`, {
      method: "DELETE",
      body: JSON.stringify({ expectedRevision }),
    }),
  checkWatchedSearches: () =>
    request(isWatchedCheckStartReply, "/watched-searches/check", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  watchedGalleryFeed: (
    feedOptions: FollowingFeedOptions & { includeWatches?: boolean },
    options?: RequestSignalOption
  ) => {
    const params = new URLSearchParams();
    if (feedOptions.view) params.set("view", feedOptions.view);
    if (feedOptions.offset !== undefined)
      params.set("offset", String(feedOptions.offset));
    if (feedOptions.limit !== undefined)
      params.set("limit", String(feedOptions.limit));
    if (feedOptions.source) params.set("source", feedOptions.source);
    if (feedOptions.searchId !== undefined)
      params.set("searchId", String(feedOptions.searchId));
    if (feedOptions.folderId !== undefined)
      params.set("folderId", String(feedOptions.folderId));
    if (feedOptions.includeWatches === false)
      params.set("includeWatches", "false");
    const path = `/watched-searches/feed?${params}`;
    // Optimistic reviews and folder moves share one cache shape across feeds.
    if (feedOptions.includeWatches === false)
      return requestGet(isWatchedGalleryPage, path, options).then(
        (page): WatchedGalleryFeed => ({ ...page, watches: [] })
      );
    return requestGet(isWatchedGalleryFeed, path, options);
  },
  reviewWatchedGalleries: (
    items: { source: DoujinSource; galleryId: string }[],
    reviewed: boolean
  ) =>
    request(isOk, "/watched-searches/review", {
      method: "POST",
      body: JSON.stringify({ items, reviewed }),
    }),
  /** One page of the Better Edition finds in a view: waiting to be reviewed, or dismissed. */
  betterEditionFinds: (
    page: {
      view: BetterEditionFindView;
      offset: number;
      limit: number;
    },
    options?: RequestSignalOption
  ) =>
    requestGet(
      isBetterEditionFindPage,
      `/doujin/better-editions?offset=${page.offset}&limit=${page.limit}&view=${page.view}`,
      options
    ),
  /** How many Better Edition finds are waiting to be reviewed: the total of the waiting list. */
  betterEditionWaitingCount: (options?: RequestSignalOption) =>
    requestGet(isCountReply, "/doujin/better-editions/count", options),
  /** Dismiss finds: they leave the waiting list and are listed as dismissed. */
  dismissBetterEditionFinds: (items: BetterEditionFindRef[]) =>
    request(isOk, "/doujin/better-editions/dismiss", {
      method: "POST",
      body: JSON.stringify({ items }),
    }),
  /** Restore dismissed finds to the waiting list. */
  restoreBetterEditionFinds: (items: BetterEditionFindRef[]) =>
    request(isOk, "/doujin/better-editions/restore", {
      method: "POST",
      body: JSON.stringify({ items }),
    }),
  /** The queued or running Better Edition Search, else the latest one, else null. */
  betterEditionSearchStatus: (options?: RequestSignalOption) =>
    requestGet(isNullableJob, "/doujin/better-editions/search", options),
  /** Queue a Better Edition Search; refused (409) while one is queued or running. */
  startBetterEditionSearch: (command: JobPayloads["find-better-editions"]) =>
    request(isIdReply, "/doujin/better-editions/search", {
      method: "POST",
      body: JSON.stringify(command),
    }),
  /** The Kavita libraries ticked for a Better Edition Search, on this Kavita server. */
  betterEditionLibraries: (options?: RequestSignalOption) =>
    requestGet(
      isBetterEditionLibraries,
      "/doujin/better-editions/libraries",
      options
    ),
  /** Replace the ticked libraries; the reply is what was saved. */
  saveBetterEditionLibraries: (libraryIds: number[]) =>
    request(isBetterEditionLibraries, "/doujin/better-editions/libraries", {
      method: "PUT",
      body: JSON.stringify({ libraryIds }),
    }),
  watchedSearchNew: (limit?: number, options?: RequestSignalOption) =>
    requestGet(
      isWatchedNewGalleryList,
      `/watched-searches/new${limit ? `?limit=${limit}` : ""}`,
      options
    ),

  // ---------------- Recommendations ----------------
  /** Today's recommendation set (cached per local date server-side). */
  recommendations: (options?: RequestSignalOption) =>
    requestGet(isRecommendationSet, "/recommendations", options),
  /** Re-roll today's picks with a fresh seed. */
  refreshRecommendations: () =>
    request(isRecommendationSet, "/recommendations/refresh", {
      method: "POST",
    }),
  /** Exclude a gallery from recommendations without marking it owned. */
  dismissGallery: (body: { source: DoujinSource; galleryId: string }) =>
    request(isRecommendationSet, "/recommendations/dismiss", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** Reallow a previously dismissed gallery. */
  undoDismissGallery: (body: { source: DoujinSource; galleryId: string }) =>
    request(isRecommendationSet, "/recommendations/undo-dismiss", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  recommendationSettings: (options?: RequestSignalOption) =>
    requestGet(isRecommendationSettings, "/recommendations/settings", options),
  recommendationFeedback: (options?: RequestSignalOption) =>
    requestGet(isRecommendationFeedback, "/recommendations/feedback", options),
  saveRecommendationFeedback: (body: FeedbackRequest) =>
    request(isSaveRecommendationFeedbackReply, "/recommendations/feedback", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  saveRecommendationSettings: (body: RecommendationSettings) =>
    request(isRecommendationSettings, "/recommendations/settings", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** Light Kavita library list (id + name) for the recommendation settings row. */
  recommendationLibraries: (options?: RequestSignalOption) =>
    requestGet(
      isRecommendationLibraryList,
      "/recommendations/libraries",
      options
    ),

  /** A candidate's metadata for one series, with its title choices (Edition Label kept). */
  seriesCandidateMetadata: (
    seriesId: number,
    providerId: string,
    providerSeriesId: string,
    options?: RequestSignalOption
  ) =>
    requestGet(
      isSeriesCandidateMetadata,
      `/series/${seriesId}/candidates/${encodeURIComponent(providerId)}/${encodeURIComponent(providerSeriesId)}`,
      options
    ),

  providers: (options?: RequestSignalOption) =>
    requestGet(isProviderInfoList, "/providers", options),
  saveProvider: (
    id: string,
    setting: { enabled?: boolean; credentials?: Record<string, string> }
  ) =>
    request(isSaveProviderReply, `/providers/${id}`, {
      method: "PUT",
      body: JSON.stringify(setting),
    }),
  testProvider: (id: string) =>
    request(isTestProviderReply, `/providers/${id}/test`, {
      method: "POST",
    }),
  settings: (options?: RequestSignalOption) =>
    requestGet(isSettings, "/settings", options),
  savePriorities: (priorities: string[]) =>
    request(isOk, "/settings/priorities", {
      method: "PUT",
      body: JSON.stringify({ priorities }),
    }),
  saveNotifications: (notifications: Settings["notifications"]) =>
    request(isSaveNotificationsReply, "/settings/notifications", {
      method: "PUT",
      body: JSON.stringify({
        notifications,
        expectedRevision: notifications.revision,
      }),
    }),
  testNotifications: (notifications: Settings["notifications"]) =>
    request(isTestNotificationsReply, "/settings/notifications/test", {
      method: "PUT",
      body: JSON.stringify({ notifications }),
    }),
  saveMatchRefreshInterval: (days: number) =>
    request(isOk, "/settings/match-refresh-interval", {
      method: "PUT",
      body: JSON.stringify({ days }),
    }),
  savePollInterval: (hours: number) =>
    request(isOk, "/settings/poll-interval", {
      method: "PUT",
      body: JSON.stringify({ hours }),
    }),
  saveWatchedSearchInterval: (minutes: number) =>
    request(isOk, "/settings/watched-search-interval", {
      method: "PUT",
      body: JSON.stringify({ minutes }),
    }),
  saveUsageData: (enabled: boolean) =>
    request(isOk, "/settings/usage-data", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),

  enqueue: <T extends JobType>(type: T, payload: JobPayloads[NoInfer<T>]) =>
    request(isIdReply, "/jobs", {
      method: "POST",
      body: JSON.stringify({ type, ...payload }),
    }),
  jobs: (options?: RequestSignalOption) =>
    requestGet(isJobList, "/jobs", options),
  /** A Task and its logs; with `afterLogId`, only the log lines newer than it. */
  job: (
    id: number,
    { afterLogId, ...options }: GetRequestOptions & { afterLogId?: number } = {}
  ) =>
    requestGet(
      isJobDetailReply,
      afterLogId === undefined
        ? `/jobs/${id}`
        : `/jobs/${id}?afterLogId=${afterLogId}`,
      options
    ),
  cancelJob: (id: number) =>
    request(isOk, `/jobs/${id}/cancel`, { method: "POST" }),
  retryJob: (id: number) =>
    request(isRetryJobReply, `/jobs/${id}/retry`, {
      method: "POST",
    }),
  dismissJob: (id: number) =>
    request(isDismissJobReply, `/jobs/${id}/dismiss`, {
      method: "POST",
    }),
  dismissAllJobs: () =>
    request(isDismissedCountReply, "/jobs/dismiss", {
      method: "POST",
    }),
  /** Restore a dismissed task to Needs attention. */
  undismissJob: (id: number) =>
    request(isOk, `/jobs/${id}/dismiss`, { method: "DELETE" }),
  removeFailedJob: (id: number) =>
    request(isRemovedCountReply, `/jobs/${id}`, {
      method: "DELETE",
    }),
  clearFailedJobs: () =>
    request(isRemovedCountReply, "/jobs/failed", {
      method: "DELETE",
    }),
  logs: (options?: RequestSignalOption) =>
    requestGet(isJobLogList, "/logs", options),

  // ---------------- Doujinshi downloader ----------------
  downloaderSettings: (options?: RequestSignalOption) =>
    requestGet(isDownloaderSettings, "/settings/downloader", options),
  saveDownloaderSettings: ({
    libraryPathMappings: _mappings,
    ...settings
  }: DownloaderSettings) =>
    request(isSaveDownloaderSettingsReply, "/settings/downloader", {
      method: "PUT",
      body: JSON.stringify(settings),
    }),
  saveLibraryPathMappings: (libraryPathMappings: LibraryPathMapping[]) =>
    request(isSaveLibraryPathMappingsReply, "/settings/library-path-mappings", {
      method: "PUT",
      body: JSON.stringify({ libraryPathMappings }),
    }),
  // ---------------- E-Hentai account (Settings) ----------------
  /** Public account view — never contains cookie values. */
  ehentaiAccount: (options?: RequestSignalOption) =>
    requestGet(isEhentaiAccountView, "/settings/ehentai", options),
  /** Save/replace the stored session. `expectedRevision` guards against concurrent saves.
   *  Omit `session` (with a saved account) to change only the site. */
  saveEhentaiAccount: (body: {
    site?: EhentaiSite;
    session?: EhentaiSessionInput;
    expectedRevision: number;
  }) =>
    request(isEhentaiAccountView, "/settings/ehentai", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  /** Test access with the saved account, or a draft session (which is never stored). */
  testEhentaiAccount: (
    mode: "saved" | "draft",
    session?: EhentaiSessionInput
  ) =>
    request(isTestEhentaiAccountReply, "/settings/ehentai/test", {
      method: "POST",
      body: JSON.stringify({ mode, ...(session ? { session } : {}) }),
    }),
  removeEhentaiAccount: (expectedRevision: number) =>
    request(isEhentaiAccountView, "/settings/ehentai", {
      method: "DELETE",
      body: JSON.stringify({ expectedRevision }),
    }),
  doujinProviders: (options?: RequestSignalOption) =>
    requestGet(isDoujinProviderList, "/doujin/providers", options),
  doujinSearch: (source: DoujinSource, query: string, sort?: DoujinSort) =>
    request(isDoujinSearchResultList, "/doujin/search", {
      method: "POST",
      body: JSON.stringify({
        source,
        query,
        ...(sort && sort !== "default" ? { sort } : {}),
      }),
    }),
  doujinSearchPage: (
    source: DoujinSource,
    query: string,
    offset: number,
    limit: number,
    sort?: DoujinSort
  ) =>
    request(isDoujinSearchPage, "/doujin/search", {
      method: "POST",
      body: JSON.stringify({
        source,
        query,
        offset,
        limit,
        ...(sort && sort !== "default" ? { sort } : {}),
      }),
    }).then((result) =>
      Array.isArray(result) ? { items: result, total: result.length } : result
    ),
  doujinSuggestions: (
    source: DoujinSource | "unified",
    query: string,
    context?: string,
    signal?: AbortSignal
  ) =>
    request(isDoujinSuggestionList, "/doujin/suggestions", {
      method: "POST",
      body: JSON.stringify({
        source,
        query,
        ...(context !== undefined ? { context } : {}),
      }),
      signal,
    }),
  /** Unified search across all sources: start with { query }, continue with
   *  { cursor, retry? }. The server replays the last served cursor. */
  unifiedSearch: (
    body: {
      query?: string;
      cursor?: string;
      retry?: string;
      sort?: UnifiedSort;
    },
    signal?: AbortSignal
  ) =>
    request(isUnifiedSearchPage, "/doujin/search/unified", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    }),
  unifiedSearchStream,
  doujinGallery: (
    source: DoujinSource,
    idOrUrl: string,
    signal?: AbortSignal
  ) =>
    request(isDoujinGallery, "/doujin/gallery", {
      method: "POST",
      body: JSON.stringify({ source, idOrUrl }),
      signal,
    }),
  startDownload: (body: {
    source: DoujinSource;
    galleryId: string;
    url?: string;
    title?: string;
    format?: "cbz" | "folder";
    mergeFolder?: string;
    chapter?: number;
    allowDuplicate?: boolean;
  }) =>
    request(isStartDownloadReply, "/downloads", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  startMergedDownloads: (body: {
    mergeFolder: string;
    items: {
      source: DoujinSource;
      galleryId: string;
      url?: string;
      chapter?: number;
      allowDuplicate?: boolean;
    }[];
  }) =>
    request(isStartMergedDownloadsReply, "/downloads/merged", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  checkDuplicates: (
    items: { source: DoujinSource; galleryId: string; url?: string }[],
    refreshLibrary = false
  ) =>
    request(isDuplicateCheck, "/downloads/duplicates", {
      method: "POST",
      body: JSON.stringify({ items, refreshLibrary }),
    }),
  libraryMatches: (items: DoujinSearchResult[]) =>
    request(isDuplicateCheck, "/downloads/library-matches", {
      method: "POST",
      body: JSON.stringify({
        items: items.map(
          ({
            source,
            galleryId,
            title,
            artists,
            language,
            pageCount,
            tags,
          }) => ({
            source,
            galleryId,
            title,
            artists,
            language,
            pageCount,
            ...(tags?.length ? { tags: tags.slice(0, 500) } : {}),
          })
        ),
      }),
    }),
  downloads: (options?: RequestSignalOption) =>
    requestGet(isDownloadTaskList, "/downloads", options),
  /** Older completed downloads beyond the live list, newest finish first. */
  downloadHistory: (
    offset: number,
    limit = 50,
    options?: RequestSignalOption
  ) =>
    requestGet(
      isDownloadHistoryPage,
      `/downloads/history?offset=${offset}&limit=${limit}`,
      options
    ),
  /** Kavita import state for completed downloads, keyed by task id. */
  downloadLibrary: (ids: number[], options?: RequestSignalOption) =>
    requestGet(
      isDownloadLibraryRecord,
      `/downloads/library?ids=${ids.join(",")}`,
      options
    ),
  /** Completed galleries for the duplicate-download badges. */
  downloadsCompleted: (options?: RequestSignalOption) =>
    requestGet(isDownloadedGalleryList, "/downloads/completed", options),
  /** .cbz files on disk for a gallery (completed task first, per-gallery folder as fallback). */
  galleryFiles: (
    source: DoujinSource,
    galleryId: string,
    title: string,
    options?: RequestSignalOption
  ) =>
    requestGet(
      isFilesReply,
      `/downloads/gallery-files?source=${encodeURIComponent(source)}&galleryId=${encodeURIComponent(galleryId)}&title=${encodeURIComponent(title)}`,
      options
    ),
  download: (id: number, options?: RequestSignalOption) =>
    requestGet(isDownloadTask, `/downloads/${id}`, options),
  downloadAction: (
    id: number,
    action: "pause" | "resume" | "cancel" | "retry"
  ) => request(isOk, `/downloads/${id}/${action}`, { method: "POST" }),
  prioritizeDownload: (id: number) =>
    request(isOk, `/downloads/${id}/prioritize`, { method: "POST" }),
  pauseAllDownloads: () =>
    request(isBulkDownloadActionReply, "/downloads/pause-all", {
      method: "POST",
    }),
  resumeAllDownloads: () =>
    request(isBulkDownloadActionReply, "/downloads/resume-all", {
      method: "POST",
    }),
  retryFailedDownloads: () =>
    request(isBulkDownloadActionReply, "/downloads/retry-failed", {
      method: "POST",
    }),
  deleteDownload: (id: number) =>
    request(isOk, `/downloads/${id}`, { method: "DELETE" }),
  clearCompletedDownloads: () =>
    request(isClearDownloadsReply, "/downloads/clear-completed", {
      method: "POST",
    }),
  clearCancelledDownloads: () =>
    request(isClearDownloadsReply, "/downloads/clear-cancelled", {
      method: "POST",
    }),

  // ---------------- ComicInfo editor ----------------
  /** Browse roots for the file picker (download dir + Kavita library paths). */
  cbzRoots: (options?: RequestSignalOption) =>
    requestGet(isCbzRootsReply, "/cbz/roots", options),
  /** List a directory's subdirectories and .cbz files. */
  cbzBrowse: (dir: string, options?: RequestSignalOption) =>
    requestGet(
      isCbzBrowseReply,
      `/cbz/browse?path=${encodeURIComponent(dir)}`,
      options
    ),
  /** Read + parse the ComicInfo.xml embedded in a .cbz. */
  cbzComicInfo: (file: string, options?: RequestSignalOption) =>
    requestGet(
      isCbzComicInfoReply,
      `/cbz/comicinfo?path=${encodeURIComponent(file)}`,
      options
    ),
  /** .cbz archives on disk for a Kavita series (resolved host-side). */
  cbzSeriesFiles: (
    seriesId: number,
    options?:
      | AbortSignal
      | (GetRequestOptions & {
          chapters?: boolean;
          includeFirstImages?: boolean;
        })
  ) => {
    const params = new URLSearchParams();
    if (options && "chapters" in options && options.chapters === false)
      params.set("chapters", "false");
    if (
      options &&
      "includeFirstImages" in options &&
      options.includeFirstImages
    )
      params.set("includeFirstImages", "true");
    const query = params.size ? `?${params}` : "";
    return requestGet(
      isCbzSeriesFilesReply,
      `/cbz/series/${seriesId}${query}`,
      options
    );
  },
  /** Image entries (pages) of a .cbz, in reading order. */
  cbzImages: (file: string, options?: RequestSignalOption) =>
    requestGet(
      isCbzImagesReply,
      `/cbz/images?path=${encodeURIComponent(file)}`,
      options
    ),
  /** Same-origin URL serving one page image from a .cbz. */
  cbzPageUrl: (file: string, name: string) =>
    `/api/cbz/page?path=${encodeURIComponent(file)}&name=${encodeURIComponent(name)}`,
};
