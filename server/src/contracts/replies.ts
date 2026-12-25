/**
 * Replies the web app reads that have no contract of their own. Routes pass
 * these types to `c.json` and `web/src/lib/api` reads the replies as them, so
 * the compiler checks both ends. Types only: nothing here reaches the web bundle.
 */
import type { DownloadTask } from "./downloads.js";
import type { DoujinFeatures } from "./doujinFeatures.js";
import type { DoujinSortOption } from "./doujinProviders/types.js";
import type { DoujinSource } from "./doujin.js";
import type { EhentaiSiteAccess } from "./ehentai.js";
import type { SuggestedFollow } from "./following.js";
import type { JobStatus } from "./jobStatus.js";
import type { LibraryContentType } from "./libraryContentType.js";
import type { MatchUpdate } from "./matchUpdates.js";
import type { MetadataHistoryEntry } from "./metadataHistory.js";
import type { NotificationSettings } from "./notifications.js";
import type { SeriesCandidateMetadata } from "./providerResults.js";
import type { SeriesMetadata } from "../providers/types.js";
import type { TitleLanguage } from "./titleLanguage.js";

/** The reply of most commands. */
export interface OkReply {
  ok: boolean;
}

export interface IdReply {
  id: number;
}

/** A queued (or already running) task. */
export interface QueuedJobReply {
  id: number;
  alreadyRunning: boolean;
}

// ---------------------------------------------------------------- Sign-in

export interface AuthStatus {
  setupRequired: boolean;
  showUsageNotice?: boolean;
  authenticated: boolean;
  username: string | null;
  doujinFeatures: DoujinFeatures | null;
}

export interface SignedInReply {
  authenticated: true;
  username: string;
  doujinFeatures: DoujinFeatures;
}

export interface LoggedOutReply {
  authenticated: false;
}

// ------------------------------------------------------------------ Tasks

export interface Job {
  canPreviewUndo?: boolean;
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

export interface JobDetailReply {
  job: Job;
  logs: JobLog[];
}

export interface RetryJobReply extends OkReply {
  id: number;
}

export interface DismissJobReply extends OkReply {
  dismissedAt: string;
}

export interface DismissedCountReply {
  dismissed: number;
}

export interface RemovedCountReply {
  removed: number;
}

// ---------------------------------------------------- Kavita and libraries

export interface KavitaLibrary {
  id: number;
  name: string;
  path?: string;
  paths?: string[];
  mediaFormat?: string;
  monitor?: boolean;
}

/** Match fields common to the shelf projection and local match record. */
interface SeriesMatchFields {
  status: string;
  providerId?: string | null;
  providerSeriesId?: string | null;
  matchScore?: number | null;
  /** A user explicitly accepted this candidate. */
  confirmed?: boolean;
  lastSyncedAt?: string | null;
  errorMessage?: string | null;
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

export interface KavitaStatus {
  configured: boolean;
  baseUrl?: string;
  hasApiKey?: boolean;
  version?: string | null;
  apiVersion?: string;
  error?: string | null;
}

export interface SaveConnectionReply {
  saved: boolean;
  /** Nothing was saved: the user must first say whether this is the same Kavita server. */
  askSameServer?: boolean | null;
  connected: boolean;
  test: string;
  canRestore: boolean;
  /** The saved server's version and test error; the server's status cache already holds them. */
  version?: string | null;
  error?: string | null;
  /** The new address is the same Kavita server, so its records moved there. */
  recordsMoved?: boolean | null;
  installationChanged?: boolean | null;
  /** The address the save replaced: blank when none was saved. */
  previousBaseUrl: string;
}

export interface TestConnectionReply {
  connected: boolean;
  test: string;
}

export interface RestoreConnectionReply {
  restored: boolean;
  baseUrl: string;
}

export interface LibraryOverrideReply {
  libraryId: number;
  priority: string[];
  autoMatch: boolean;
  titleLanguage?: TitleLanguage | null;
  contentType?: LibraryContentType;
}

export interface LowConfidenceReply {
  count: number;
  threshold: number;
}

// ----------------------------------------------------------------- Series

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

export interface SeriesDetailReply {
  series: KavitaSeriesView;
  match: SeriesMatch | null;
  metadata: SeriesMetadata | null;
  kavita: KavitaSeriesMetadata | null;
}

export interface AppliedCoverReply {
  coverUrl: string | null;
  volumeCoverUrls: string[] | null;
}

export interface ManualMatchReply {
  candidate: MatchCandidate;
  preview: SeriesCandidateMetadata;
}

export interface MetadataHistoryPage {
  items: MetadataHistoryEntry[];
  nextCursor: number | null;
}

// ------------------------------------------------------------------- Home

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

export interface CountReply {
  count: number;
}

// --------------------------------------------------------------- Settings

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
  /** Which provider title H-Tosho proposes and applies. */
  titleLanguage: TitleLanguage;
  /** Send the anonymous usage report once a day. On unless the user turns it off. */
  sendUsageData: boolean;
  showUsageNotice: boolean;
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

export interface SaveProviderReply extends OkReply {
  provider: ProviderInfo;
}

export interface TestProviderReply extends OkReply {
  error?: string;
}

export interface SaveNotificationsReply extends OkReply {
  notifications: NotificationSettings;
}

export interface TestNotificationsReply {
  discord: string;
}

export interface SaveDownloaderSettingsReply extends OkReply {
  settings: DownloaderSettings;
}

export interface LibraryPathMappingsReply {
  libraryPathMappings: LibraryPathMapping[];
}

export interface TestEhentaiAccountReply {
  eHentai: EhentaiSiteAccess;
  exHentai: EhentaiSiteAccess;
  testedAt: string;
  saved: boolean;
}

// --------------------------------------------------------------- Discover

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
  titleAlt?: string;
  groups?: string[];
  coverUrl?: string | null;
  tags: string[];
  artists: string[];
  language?: string | null;
  pageCount?: number | null;
  /** When the gallery was uploaded/published (ISO 8601 date string). */
  uploadedAt?: string | null;
  /** Canonical gallery URL; frozen as the download origin at enqueue time. */
  url?: string;
  /** Shown before its artists and tags are known; they follow. */
  detailsPending?: boolean;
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

export interface DoujinSearchPage {
  items: DoujinSearchResult[];
  total: number;
}

// -------------------------------------------------------------- Downloads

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

/** A gallery with a completed download task (duplicate-download guard). */
export interface DownloadedGallery {
  source: DoujinSource;
  galleryId: string;
  title: string | null;
  finishedAt: string | null;
}

export interface StartDownloadReply {
  id: number;
  status: string;
}

export interface StartMergedDownloadsReply {
  items: {
    source: DoujinSource;
    galleryId: string;
    id?: number;
    error?: string;
  }[];
}

export interface FilesReply {
  files: string[];
}

export interface BulkDownloadActionReply extends OkReply {
  count: number;
  /** The downloads the server changed; it leaves the others alone. */
  ids?: number[] | null;
}

export interface ClearDownloadsReply extends OkReply {
  removed: number;
}

// -------------------------------------------------------------- Following

export interface SuggestedFollowsReply {
  items: SuggestedFollow[];
}

export interface WatchedCheckStartReply {
  id: number;
  alreadyRunning?: boolean;
}

// -------------------------------------------------------- Recommendations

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

/** One local .cbz archive the user can link an owned pick to. */
export interface LibraryArchiveOption {
  path: string;
  fileName: string;
  folder: string;
  title: string;
  artists: string[];
  pageCount?: number;
  suggested?: boolean;
}

export interface LibraryArchiveSearchReply {
  archives: LibraryArchiveOption[];
  total: number;
  suggestedCount: number;
}

/** The picks after a dismissal. */
export interface DismissReply extends RecommendationSet {
  /** For a gallery the user already has: the title of the closest owned copy, if any. */
  closestCopy?: string | null;
  /** The local archive this gallery was linked to, when the user chose one. */
  linkedArchive?: { path: string; fileName: string } | null;
}

export interface SaveRecommendationFeedbackReply {
  feedback: RecommendationFeedback;
  recommendations: RecommendationSet;
}

export interface RecommendationLibrary {
  id: number;
  name: string;
}

// ---------------------------------------------------------- Archive viewer

export interface CbzRootsReply {
  roots: string[];
}

export interface CbzBrowseReply {
  path: string;
  parent: string | null;
  dirs: string[];
  files: string[];
}

export interface CbzComicInfoReply {
  path: string;
  hasEntry: boolean;
  fields: Record<string, string>;
  order: string[];
  raw: string | null;
}

export interface CbzSeriesFilesReply {
  seriesId: number;
  name: string;
  dir: string | null;
  reason: string | null;
  files: string[];
  unlisted: string[];
  chapterNumbers: Record<string, string>;
  firstImages?: string[] | null;
}

/** Nothing may be deleted, and why. */
export interface DeletionRefusal {
  dir: null;
  reason: string;
}

export type SeriesDeletionReply =
  | DeletionRefusal
  | {
      dir: string;
      reason: null;
      own: number;
      sideFiles: number;
      unlisted: number;
      wholeFolder: boolean;
    };

export type DeletableArchivesReply =
  | DeletionRefusal
  | {
      dir: string;
      reason: null;
      files: { path: string; name: string }[];
      unlisted: number;
      onlyFile: boolean;
    };

export interface CbzImagesReply {
  path: string;
  images: string[];
}
