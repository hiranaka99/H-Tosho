import type { AutomaticCoverRepair } from "../contracts/coverRepair.js";
import type { DoujinSource } from "../contracts/doujin.js";
import type { DownloadTask } from "../contracts/downloads.js";
import type { JobContext, MergeSeriesCommand } from "../contracts/jobs.js";
import type { MergeProtectionPreview } from "../contracts/mergeProtection.js";
import type { DownloadPublicationTarget } from "../downloader/publishGuard.js";
import type { JobTypeLifecycleHook } from "../jobs/lifecycle.js";
import type { Job, LogFn } from "../jobs/queue.js";
import type { MetadataSnapshotClient } from "../services/metadataHistory.js";
import type {
  KavitaChapterDto,
  KavitaLibrary,
  KavitaSeries,
} from "../kavita/types.js";

export type { DownloadPublicationTarget };

export type ProtectedMergeErrorStatus = 400 | 409 | 502 | 503;

/** Domain error with HTTP status semantics for route callers. */
export class ProtectedMergeError extends Error {
  readonly status: ProtectedMergeErrorStatus;

  constructor(message: string, status: ProtectedMergeErrorStatus = 409) {
    super(message);
    this.name = "ProtectedMergeError";
    this.status = status;
  }
}

export interface AttachedMergeDownload {
  downloadId: number;
  source: DoujinSource;
  galleryId: string;
  title: string;
  chapter: string;
  allowDuplicate: boolean;
  url?: string;
}

/** Rejects Promise-returning enqueue callbacks at compile time so no await can split inserts from linkage. */
export type SyncOnly<T> = T extends PromiseLike<unknown> ? never : T;

export interface MergedDownloadRegistration<TPrepared, TResult> {
  /** Async preflight (metadata / duplicate preparation) run between initial review and post-prepare recheck. */
  prepare: () => Promise<TPrepared>;
  /** Finish asynchronous duplicate checks after recheck, then commit in the same turn. */
  withEnqueue?: (
    prepared: TPrepared,
    commit: (ready: TPrepared) => SyncOnly<TResult>
  ) => Promise<SyncOnly<TResult>>;
  /**
   * Synchronous commit step. Enqueues downloads and calls `attach(...)` for each accepted download
   * without awaiting; Protected Merge links the merge job and `merge_job_id` in the same turn.
   */
  enqueue: (
    prepared: TPrepared,
    attach: (entry: AttachedMergeDownload) => void
  ) => SyncOnly<TResult>;
}

export interface MergeJobResult {
  [key: string]: number | string | string[] | boolean | undefined;
  processed: number;
  matched: 0;
  failed: number;
  verificationSkipped?: true;
}

/**
 * Remote Kavita seam: what Protected Merge reads and writes, plus the reads
 * its metadata history journal needs (snapshot and cover observation).
 */
export interface KavitaMergeClient extends MetadataSnapshotClient {
  getLibraries(): Promise<KavitaLibrary[]>;
  getSeries(libraryId: number): Promise<KavitaSeries[]>;
  getSeriesById(seriesId: number): Promise<KavitaSeries>;
  getChaptersBySeries(seriesId: number): Promise<KavitaChapterDto[]>;
  scanLibrary(libraryId: number): Promise<void>;
  scanSeries(libraryId: number, seriesId: number): Promise<void>;
  deleteSeries(seriesId: number): Promise<void>;
  updateSeriesMetadata(
    seriesId: number,
    patch: { name: string }
  ): Promise<void>;
  isTaskRunning(): Promise<boolean>;
}

export interface KavitaMergeSession extends KavitaMergeClient {
  readonly connectionKey: string;
}

export interface KavitaMergePort {
  /** Returns a session bound to the live Kavita configuration, or null when unconfigured. */
  current(): KavitaMergeSession | null;
  /** Current normalized Kavita connection key (empty string when unconfigured). */
  connectionKey(): string;
}

export interface MergeSettingsPort {
  getDownloaderPaths(): {
    downloadDirectory: string;
    libraryPathMappings: { kavitaPath: string; localPath: string }[];
  };
}

export interface MergeDownloadPort {
  get(id: number): DownloadTask | null;
  findActive(source: DoujinSource, galleryId: string): DownloadTask | null;
  findCompleted(source: DoujinSource, galleryId: string): DownloadTask | null;
  hasPendingRetry(id: number): boolean;
  isRunning(id: number): boolean;
  enqueueForMerge(plan: {
    source: DoujinSource;
    galleryId: string;
    title: string;
    chapter?: number;
    mergeJobId: number;
    url?: string;
  }): number;
  retry(id: number, signal?: AbortSignal): Promise<boolean>;
  cancel(id: number): boolean;
  cancelByMergeJob(mergeJobId: number): void;
  attachToMergeJob(downloadIds: readonly number[], mergeJobId: number): void;
  reassignMergeJob(
    downloadId: number,
    fromMergeJobId: number,
    toMergeJobId: number
  ): void;
  markOutputPublished(oldPath: string, newPath: string): void;
  subscribe(listener: (task: DownloadTask) => void): () => void;
  subscribeRemovals(listener: (ids: number[]) => void): () => void;
}

export interface MergeJobPort {
  get(id: number): Job | null;
  enqueueMergeJob(
    command: MergeSeriesCommand,
    initialState: Record<string, unknown>
  ): number;
  setProgress(jobId: number, current: number, total: number): void;
  isCancelRequested(jobId: number): boolean;
  updateContext(jobId: number, context: JobContext): void;
  invalidateContextCache(jobIds: number | readonly number[]): void;
  /** Append a line to a job's log, also after the job has finished. */
  log(jobId: number, level: "info" | "warn", message: string): void;
}

/** The local library index a merge keeps in step: duplicate detection and match discovery. */
export interface MergeLibraryIndexPort {
  checkDownloadDuplicates(
    plans: { source: DoujinSource; galleryId: string; url?: string }[],
    sourceFiles?: string[]
  ): Promise<Set<string>>;
  invalidateDuplicateArchive(file: string): void;
  queueMatchDiscovery(targetDir: string, seriesName?: string): void;
}

export interface MergeCoverRepairOptions {
  /** Receives the repair's outcome: `info` when repaired, `warn` when it failed. */
  log: (level: "info" | "warn", message: string) => void;
  signal?: AbortSignal;
  /** The merge job the repair's Metadata history entry belongs to. */
  jobId?: number;
}

/** Restores a merged series' missing Kavita cover (the shared automatic cover repair). */
export interface MergeCoverPort {
  /**
   * For a caller that already holds the series' lock; the merge holds every
   * series. Respects the Field Policy, and logs and returns a failed repair
   * instead of throwing.
   */
  repairMissingCoverWithinLock(
    series: { id: number; name: string },
    options: MergeCoverRepairOptions
  ): Promise<AutomaticCoverRepair>;
}

export interface ProtectedMergeDeps {
  kavita: KavitaMergePort;
  settings: MergeSettingsPort;
  downloads: MergeDownloadPort;
  jobs: MergeJobPort;
  covers: MergeCoverPort;
  libraryIndex?: Partial<MergeLibraryIndexPort>;
}

export interface ProtectedMergeTiming {
  kavitaCacheTtlMs?: number;
  downloadFallbackPollMs?: number;
  scanPollMs?: number;
  scanGraceMs?: number;
  /** How long after a scan request an idle Kavita may be checked for the merged archives. */
  scanSettleMs?: number;
  mergeVerifyTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ResolvedMergeTiming {
  kavitaCacheTtlMs: number;
  downloadFallbackPollMs: number;
  scanPollMs: number;
  scanGraceMs: number;
  scanSettleMs: number;
  mergeVerifyTimeoutMs: number;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ProtectedMerge {
  /** Validate and evaluate a read-only Protected Merge preview. */
  preview(rawOrRequest: unknown): Promise<MergeProtectionPreview>;

  /** Review -> prepare -> recheck -> synchronous enqueue & atomic merge-job linkage. */
  registerMergedDownloads<TPrepared, TResult>(
    mergeFolder: string,
    steps: MergedDownloadRegistration<TPrepared, TResult>
  ): Promise<SyncOnly<TResult>>;

  /** Guard CBZ download publication for both job-backed and legacy direct-merge downloads. */
  guardDownloadPublication<T>(
    target: DownloadPublicationTarget,
    commit: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T>;

  /** Execute a `merge-series` job end-to-end across its two-phase lock bracket. */
  executeMergeJob(
    job: Job,
    log: LogFn,
    signal?: AbortSignal
  ): Promise<MergeJobResult>;

  /** Late-index Field Policy recovery for callers that do NOT hold `series:<id>` lock. */
  recoverSeries(seriesId: number): Promise<void>;

  /** Late-index Field Policy recovery for callers that ALREADY hold `series:<id>` lock (never reacquires locks). */
  recoverSeriesWithinLock(seriesId: number): Promise<void>;

  /** Lifecycle hook for `'merge-series'` jobs, registered through `jobs/lifecycle.ts`. */
  readonly jobLifecycleHook: JobTypeLifecycleHook;
}
