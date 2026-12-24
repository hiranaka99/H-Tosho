import {
  sqliteTable,
  text,
  integer,
  real,
  blob,
  index,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { needsAttentionSql } from "./jobAttention.js";
import { LIBRARY_CONTENT_TYPES } from "../contracts/libraryContentType.js";

/**
 * Drizzle ORM schema for H-Tosho's local SQLite store.
 * All persistent app state: provider credentials, priorities, field-level
 * aggregation config, library overrides, match cache, jobs and sync history.
 */

export const providerCredentials = sqliteTable("provider_credentials", {
  providerId: text("provider_id").primaryKey(),
  credentialsJson: text("credentials_json").notNull().default("{}"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
});

export const metadataOperations = sqliteTable(
  "metadata_operations",
  {
    sequence: integer("sequence").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    jobId: integer("job_id"),
    restoredFromOperationId: text("restored_from_operation_id"),
    matchUndo: text("match_undo"),
    matchBeforeJson: text("match_before_json"),
    matchAfterJson: text("match_after_json"),
    origin: text("origin").notNull(),
    status: text("status").notNull().default("running"),
    version: integer("version").notNull().default(1),
    fieldsJson: text("fields_json").notNull(),
    changedFieldsJson: text("changed_fields_json").notNull().default("[]"),
    desiredJson: text("desired_json").notNull(),
    policyRevision: integer("policy_revision").notNull(),
    beforeJson: text("before_json").notNull(),
    afterJson: text("after_json"),
    message: text("message"),
    createdAt: text("created_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (table) => [
    index("idx_metadata_operations_series").on(
      table.connectionKey,
      table.seriesId,
      sql`"sequence" DESC`
    ),
    index("idx_metadata_operations_finished")
      .on(table.finishedAt)
      .where(sql`"status" <> 'running'`),
  ]
);

export const metadataOperationSteps = sqliteTable(
  "metadata_operation_steps",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    operationId: text("operation_id").notNull(),
    target: text("target").notNull(),
    beforeJson: text("before_json").notNull(),
    afterJson: text("after_json"),
    status: text("status").notNull().default("prepared"),
  },
  (table) => [
    uniqueIndex("idx_metadata_operation_target").on(
      table.operationId,
      table.target
    ),
  ]
);

/** Content-addressed binary assets, served only through an authorized operation reference. */
export const metadataAssets = sqliteTable(
  "metadata_assets",
  {
    id: text("id").primaryKey(),
    mediaType: text("media_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    data: blob("data", { mode: "buffer" }).notNull(),
  },
  (table) => [index("idx_metadata_assets_byte_size").on(table.byteSize)]
);

/** One series-cover checkpoint per operation; volume checkpoints share the same retained assets. */
export const metadataSeriesCovers = sqliteTable(
  "metadata_series_covers",
  {
    operationId: text("operation_id").primaryKey(),
    status: text("status").notNull().default("preparing"),
    beforeState: text("before_state").notNull().default("unavailable"),
    beforeAssetId: text("before_asset_id"),
    beforeLocked: integer("before_locked", { mode: "boolean" }),
    beforeEvidenceJson: text("before_evidence_json"),
    beforeReason: text("before_reason"),
    afterState: text("after_state").notNull().default("unavailable"),
    afterAssetId: text("after_asset_id"),
    afterLocked: integer("after_locked", { mode: "boolean" }),
    afterReason: text("after_reason"),
    afterEvidenceJson: text("after_evidence_json"),
    requestedLock: integer("requested_lock", { mode: "boolean" }),
    writeAcknowledged: integer("write_acknowledged", { mode: "boolean" })
      .notNull()
      .default(false),
    reservedBytes: integer("reserved_bytes").notNull().default(0),
  },
  (table) => [
    index("idx_metadata_series_covers_before").on(table.beforeAssetId),
    index("idx_metadata_series_covers_after").on(table.afterAssetId),
    index("idx_metadata_series_covers_reserved")
      .on(table.reservedBytes)
      .where(sql`"reserved_bytes" > 0`),
  ]
);

export const metadataVolumeCovers = sqliteTable(
  "metadata_volume_covers",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    operationId: text("operation_id").notNull(),
    volumeId: integer("volume_id").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull().default("preparing"),
    beforeState: text("before_state").notNull().default("unavailable"),
    beforeAssetId: text("before_asset_id"),
    beforeLocked: integer("before_locked", { mode: "boolean" }),
    beforeEvidenceJson: text("before_evidence_json"),
    beforeReason: text("before_reason"),
    afterState: text("after_state").notNull().default("unavailable"),
    afterAssetId: text("after_asset_id"),
    afterLocked: integer("after_locked", { mode: "boolean" }),
    afterEvidenceJson: text("after_evidence_json"),
    afterReason: text("after_reason"),
    requestedLock: integer("requested_lock", { mode: "boolean" }),
    writeAcknowledged: integer("write_acknowledged", { mode: "boolean" })
      .notNull()
      .default(false),
    reservedBytes: integer("reserved_bytes").notNull().default(0),
  },
  (table) => [
    uniqueIndex("idx_metadata_volume_cover_operation").on(
      table.operationId,
      table.volumeId
    ),
    index("idx_metadata_volume_covers_before").on(table.beforeAssetId),
    index("idx_metadata_volume_covers_after").on(table.afterAssetId),
    index("idx_metadata_volume_covers_reserved")
      .on(table.reservedBytes)
      .where(sql`"reserved_bytes" > 0`),
  ]
);

/** Unconsumed previews expire; approved plans copy all write authority durably. */
export const metadataRestorePreviews = sqliteTable(
  "metadata_restore_previews",
  {
    id: text("id").primaryKey(),
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    sourceOperationId: text("source_operation_id").notNull(),
    previewJson: text("preview_json").notNull(),
    expectedJson: text("expected_json").notNull(),
    desiredJson: text("desired_json").notNull(),
    archivesJson: text("archives_json").notNull().default("[]"),
    coversJson: text("covers_json").notNull().default("[]"),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    consumedAt: text("consumed_at"),
  },
  (table) => [
    index("idx_metadata_restore_preview_expiry").on(table.expiresAt),
    index("idx_metadata_restore_preview_source").on(table.sourceOperationId),
  ]
);

export const metadataRestorePlans = sqliteTable(
  "metadata_restore_plans",
  {
    id: text("id").primaryKey(),
    previewId: text("preview_id").notNull(),
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    sourceOperationId: text("source_operation_id").notNull(),
    operationId: text("operation_id"),
    jobId: integer("job_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("approved"),
    expectedJson: text("expected_json").notNull(),
    desiredJson: text("desired_json").notNull(),
    archivesJson: text("archives_json").notNull().default("[]"),
    coversJson: text("covers_json").notNull().default("[]"),
    nativeLockFieldsJson: text("native_lock_fields_json").notNull(),
    policyRevision: integer("policy_revision").notNull(),
    createdAt: text("created_at").notNull(),
    finishedAt: text("finished_at"),
    message: text("message"),
  },
  (table) => [
    uniqueIndex("idx_metadata_restore_idempotency").on(
      table.connectionKey,
      table.idempotencyKey
    ),
    uniqueIndex("idx_metadata_restore_plan_preview").on(table.previewId),
    index("idx_metadata_restore_plan_job").on(table.jobId),
    index("idx_metadata_restore_plan_source").on(table.sourceOperationId),
    index("idx_metadata_restore_plan_operation").on(table.operationId),
  ]
);

export const seriesFieldPolicies = sqliteTable(
  "series_field_policies",
  {
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    lockedFieldsJson: text("locked_fields_json").notNull().default("[]"),
    revision: integer("revision").notNull().default(1),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_series_field_policy").on(
      table.connectionKey,
      table.seriesId
    ),
  ]
);

/** Series whose curator applied a provider title without its Edition Label; later syncs keep it plain. */
export const seriesPlainTitleChoices = sqliteTable(
  "series_plain_title_choices",
  {
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    chosenAt: text("chosen_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_series_plain_title_choice").on(
      table.connectionKey,
      table.seriesId
    ),
  ]
);

export const providerPriorities = sqliteTable("provider_priorities", {
  providerId: text("provider_id").primaryKey(),
  position: integer("position").notNull(),
});

export const libraryOverrides = sqliteTable("library_overrides", {
  libraryId: integer("library_id").primaryKey(),
  contentType: text("content_type", { enum: LIBRARY_CONTENT_TYPES })
    .notNull()
    .default("automatic"),
  priorityJson: text("priority_json").notNull().default("[]"),
  autoMatch: integer("auto_match", { mode: "boolean" }).notNull().default(true),
  titleLanguage: text("title_language"),
});

export const seriesMatches = sqliteTable(
  "series_matches",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kavitaSeriesId: integer("kavita_series_id").notNull().unique(),
    /** unmatched | matched | syncing | failed */
    status: text("status").notNull().default("unmatched"),
    providerId: text("provider_id"),
    providerSeriesId: text("provider_series_id"),
    matchScore: real("match_score"),
    /** A user explicitly accepted this provider candidate. Independent of title similarity. */
    confirmed: integer("confirmed", { mode: "boolean" })
      .notNull()
      .default(false),
    /** Aggregated metadata (JSON) captured at match time */
    metadataJson: text("metadata_json"),
    errorMessage: text("error_message"),
    lastSyncedAt: text("last_synced_at"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    index("idx_series_matches_status_review").on(
      table.status,
      table.confirmed,
      table.matchScore
    ),
  ]
);

/**
 * Libraries whose baseline has been recorded, per Kavita server address. The
 * row with `library_id` 0 is a marker, not a library: see `upgradeBaselines.ts`.
 */
export const libraryBaselines = sqliteTable(
  "library_baselines",
  {
    connectionKey: text("connection_key").notNull(),
    libraryId: integer("library_id").notNull(),
    recordedAt: text("recorded_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_library_baselines_library").on(
      table.connectionKey,
      table.libraryId
    ),
  ]
);

/** The series in a library's baseline: scans never match them automatically. */
export const libraryBaselineSeries = sqliteTable(
  "library_baseline_series",
  {
    connectionKey: text("connection_key").notNull(),
    libraryId: integer("library_id").notNull(),
    seriesId: integer("series_id").notNull(),
  },
  (table) => [
    uniqueIndex("idx_library_baseline_series").on(
      table.connectionKey,
      table.libraryId,
      table.seriesId
    ),
  ]
);

/** Read-only discovery results, separate from accepted matches and Kavita metadata. */
export const matchSuggestions = sqliteTable(
  "match_suggestions",
  {
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    name: text("name").notNull(),
    libraryId: integer("library_id").notNull(),
    libraryName: text("library_name").notNull(),
    cover: text("cover"),
    candidatesJson: text("candidates_json").notNull(),
    checkedAt: text("checked_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_match_suggestions_series").on(
      table.connectionKey,
      table.seriesId
    ),
  ]
);

/** A rejection applies to one candidate; a different candidate can surface later. */
export const rejectedMatchCandidates = sqliteTable(
  "rejected_match_candidates",
  {
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    providerId: text("provider_id").notNull(),
    providerSeriesId: text("provider_series_id").notNull(),
    rejectedAt: text("rejected_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_rejected_match_candidate").on(
      table.connectionKey,
      table.seriesId,
      table.providerId,
      table.providerSeriesId
    ),
  ]
);

/**
 * Provider changes to the exact candidate a series is matched to, found by the
 * scheduled refresh. A different or better candidate is never recorded here.
 * `dismissedHash` hides one specific update; a later provider change reappears.
 */
export const matchUpdates = sqliteTable(
  "match_updates",
  {
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    providerId: text("provider_id").notNull(),
    providerSeriesId: text("provider_series_id").notNull(),
    name: text("name").notNull(),
    libraryId: integer("library_id"),
    libraryName: text("library_name"),
    cover: text("cover"),
    /** Fingerprint of the provider metadata seen by the latest refresh. */
    latestHash: text("latest_hash").notNull(),
    /** That provider metadata; changes are recomputed against the applied match on read. */
    latestJson: text("latest_json").notNull(),
    detectedAt: text("detected_at").notNull(),
    checkedAt: text("checked_at").notNull(),
    dismissedHash: text("dismissed_hash"),
    notifiedHash: text("notified_hash"),
  },
  (table) => [
    uniqueIndex("idx_match_updates_series").on(
      table.connectionKey,
      table.seriesId
    ),
  ]
);

/**
 * Kavita series search metadata (library artists and tags) saved across
 * restarts, so a library opens without one Kavita request per series. A
 * definitive Kavita answer per series, refreshed in the background once it is
 * older than the refresh window (see `services/seriesArtists.ts`).
 */
export const seriesSearchMetadata = sqliteTable(
  "series_search_metadata",
  {
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    /** Summarized artist names, in display priority order. */
    artistsJson: text("artists_json").notNull(),
    /** Tag titles; `[]` means no tags, NULL means Kavita sent no tag list. */
    tagsJson: text("tags_json"),
    /**
     * Genre titles, for recommendation taste signals. NULL on rows saved
     * before genres were kept; those cannot stand in for a Kavita read.
     */
    genresJson: text("genres_json"),
    /** Kavita's web links text, for recommendation taste signals. */
    webLinks: text("web_links"),
    /** When Kavita was last read for this series (epoch milliseconds). */
    readAt: integer("read_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_series_search_metadata_series").on(
      table.connectionKey,
      table.seriesId
    ),
    index("idx_series_search_metadata_read_at").on(table.readAt),
  ]
);

export const jobs = sqliteTable(
  "jobs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** scan-new | match-unmatched | match-library | match-series | sync-series | apply-series | clear-overrides | check-watched-searches | edit-comicinfo | merge-series (see src/jobs/queue.ts JOB_TYPES) */
    type: text("type").notNull(),
    payloadJson: text("payload_json").notNull().default("{}"),
    stateJson: text("state_json").notNull().default("{}"),
    /** queued | running | completed | failed */
    status: text("status").notNull().default("queued"),
    progressCurrent: integer("progress_current").notNull().default(0),
    progressTotal: integer("progress_total").notNull().default(0),
    resultJson: text("result_json"),
    hasWarnings: integer("has_warnings", { mode: "boolean" })
      .notNull()
      .default(false),
    errorMessage: text("error_message"),
    errorCode: text("error_code"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    /** UTC ISO-8601 time the user dismissed a failed or warning task from Needs attention. */
    dismissedAt: text("dismissed_at"),
  },
  (table) => [
    index("idx_jobs_status").on(table.status),
    index("idx_jobs_status_finished").on(table.status, table.finishedAt),
    index("idx_jobs_type_id").on(table.type, table.id),
    index("idx_jobs_attention")
      .on(table.dismissedAt, table.hasWarnings)
      .where(needsAttentionSql),
    index("idx_jobs_active")
      .on(table.type, table.id)
      .where(sql`"status" IN ('queued', 'running')`),
  ]
);

/** A Task's applied matches survive metadata retention and server switches. */
export const taskMatches = sqliteTable(
  "task_matches",
  {
    operationId: text("operation_id").primaryKey(),
    jobId: integer("job_id").notNull(),
    connectionKey: text("connection_key").notNull(),
    seriesId: integer("series_id").notNull(),
    name: text("name").notNull(),
  },
  (table) => [
    uniqueIndex("idx_task_matches_series").on(
      table.jobId,
      table.connectionKey,
      table.seriesId
    ),
  ]
);

export const jobLogs = sqliteTable(
  "job_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    jobId: integer("job_id").notNull(),
    level: text("level").notNull().default("info"),
    message: text("message").notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [index("idx_job_logs_job_id").on(table.jobId)]
);

export const syncHistory = sqliteTable(
  "sync_history",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kavitaSeriesId: integer("kavita_series_id").notNull(),
    seriesTitle: text("series_title"),
    /** matched | updated | failed | unmatched | cover | cleared */
    action: text("action").notNull(),
    detailsJson: text("details_json"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    index("idx_sync_history_series").on(table.kavitaSeriesId),
    index("idx_sync_history_created").on(table.createdAt),
  ]
);

export const downloadQueue = sqliteTable(
  "download_queue",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** hitomi | nhentai | ehentai */
    source: text("source").notNull(),
    galleryId: text("gallery_id").notNull(),
    /**
     * Provider-resolved canonical gallery URL, frozen at enqueue time (e.g.
     * `https://exhentai.org/g/<gid>/<token>/`). Nullable for sources without a
     * canonical URL. Never carries credentials; the worker re-resolves with
     * current server-side credentials.
     */
    sourceUrl: text("source_url"),
    title: text("title"),
    /** queued | downloading | completed | failed | paused */
    status: text("status").notNull().default("queued"),
    progressCurrent: integer("progress_current").notNull().default(0),
    progressTotal: integer("progress_total").notNull().default(0),
    speed: real("speed"),
    currentFile: text("current_file"),
    /** Total image bytes received so far this run. */
    bytesCurrent: integer("bytes_current").notNull().default(0),
    /** Total image bytes expected for the run (0 until known). */
    bytesTotal: integer("bytes_total").notNull().default(0),
    /** cbz | folder */
    outputFormat: text("output_format").notNull().default("cbz"),
    outputPath: text("output_path"),
    /** When set, the task writes into this shared folder (series merge) instead of its own per-gallery folder. */
    mergeFolder: text("merge_folder"),
    /** Manual chapter number written to ComicInfo.Number for merged downloads. */
    chapterNumber: integer("chapter_number"),
    /** A merge job owns this download and performs the final Kavita scan. */
    mergeJobId: integer("merge_job_id"),
    /** Queue priority: claimNext picks higher values first (ties break on id ASC). */
    priority: integer("priority").notNull().default(0),
    errorMessage: text("error_message"),
    phase: text("phase"),
    errorCode: text("error_code"),
    retryAt: text("retry_at"),
    retryCount: integer("retry_count").notNull().default(0),
    attempt: integer("attempt").notNull().default(0),
    revision: integer("revision").notNull().default(0),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
  },
  (table) => [
    index("idx_download_queue_gallery").on(table.source, table.galleryId),
    // Matches claimNext's `status = 'queued' ORDER BY priority DESC, id ASC`
    // exactly, so the next task is read from the index without a temp sort.
    index("idx_download_queue_claim").on(
      table.status,
      sql`"priority" DESC`,
      table.id
    ),
    index("idx_download_queue_status_finished").on(
      table.status,
      table.finishedAt
    ),
    index("idx_download_queue_status_id").on(
      table.status,
      sql`"id" DESC`,
      table.source,
      table.galleryId
    ),
    index("idx_download_queue_merge_folder").on(table.mergeFolder),
    index("idx_download_queue_output_path").on(table.outputPath),
    index("idx_download_queue_merge_job").on(table.mergeJobId),
  ]
);

/**
 * Small cover thumbnail of a completed download, fetched from the Doujin
 * Provider's own cover image after completion so download history never
 * decodes a full-resolution first page. Removed with its download row.
 */
export const downloadThumbnails = sqliteTable("download_thumbnails", {
  downloadId: integer("download_id")
    .primaryKey()
    .references(() => downloadQueue.id, { onDelete: "cascade" }),
  contentType: text("content_type").notNull(),
  data: blob("data", { mode: "buffer" }).notNull(),
});

export const watchedSearchFolders = sqliteTable("watched_search_folders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  position: integer("position").notNull(),
  revision: integer("revision").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(current_timestamp)`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(current_timestamp)`),
});

/**
 * Saved doujin searches that are re-run periodically; new results trigger a
 * Discord notification. `source` + `query` mirror the Downloader's search box
 * (e.g. source=hitomi, query="artist:konboi language:english").
 */
export const watchedSearches = sqliteTable(
  "watched_searches",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** A Doujin Provider whose `watch` capability is on: hitomi | nhentai | ehentai */
    source: text("source").notNull(),
    query: text("query").notNull(),
    displayName: text("display_name"),
    folderId: integer("folder_id"),
    pausedAt: text("paused_at"),
    intervalMinutes: integer("interval_minutes"),
    notificationMode: text("notification_mode").notNull().default("immediate"),
    revision: integer("revision").notNull().default(0),
    nextCheckAt: text("next_check_at"),
    lastCheckedAt: text("last_checked_at"),
    lastResultCount: integer("last_result_count"),
    /** Rows in `watched_search_seen` for this watch, kept in step by each check. */
    seenCount: integer("seen_count").notNull().default(0),
    /** New galleries from the last check that found something (JSON array; null = no check yet). */
    lastResultsJson: text("last_results_json"),
    lastNewCount: integer("last_new_count"),
    lastFindsAt: text("last_finds_at"),
    lastAttemptedAt: text("last_attempted_at"),
    lastFailedAt: text("last_failed_at"),
    lastError: text("last_error"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    uniqueIndex("idx_watched_searches_source_query").on(
      table.source,
      table.query
    ),
    index("idx_watched_searches_due").on(table.nextCheckAt, table.id),
  ]
);

/** Galleries already reported for a watched search (dedupe across checks). */
export const watchedSearchSeen = sqliteTable(
  "watched_search_seen",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    searchId: integer("search_id").notNull(),
    /** Redundant with the parent row so a deleted search's history stays queryable. */
    source: text("source").notNull(),
    galleryId: text("gallery_id").notNull(),
    firstSeenAt: text("first_seen_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    uniqueIndex("idx_watched_search_seen_unique").on(
      table.searchId,
      table.source,
      table.galleryId
    ),
    index("idx_watched_search_seen_search_id").on(table.searchId, table.id),
  ]
);
/**
 * Galleries a watch reported as new, with enough metadata to render them in
 * the Downloader's inbox and history without re-scraping. Discoveries remain
 * after review or watch removal; the feed is paginated at query time.
 */
export const watchedSearchNew = sqliteTable(
  "watched_search_new",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    searchId: integer("search_id").notNull(),
    source: text("source").notNull(),
    /** The watch query that found the gallery (shown as "via …" in the feed). */
    query: text("query").notNull(),
    /** Readable provenance retained after the watch is removed. */
    watchLabel: text("watch_label").notNull().default(""),
    galleryId: text("gallery_id").notNull(),
    title: text("title").notNull(),
    url: text("url"),
    coverUrl: text("cover_url"),
    pageCount: integer("page_count"),
    artistsJson: text("artists_json").notNull().default("[]"),
    language: text("language"),
    reviewedAt: text("reviewed_at"),
    /** Owned copy this find is an uncensored/decensored edition of (JSON), recorded when it was found. */
    betterEditionJson: text("better_edition_json"),
    /** A single send checkpoint prevents duplicate Discord messages across overlapping watches. */
    notificationAttemptedAt: text("notification_attempted_at"),
    /** ISO 8601 timestamp of the check that first reported the gallery. */
    foundAt: text("found_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_watched_search_new_unique").on(
      table.searchId,
      table.source,
      table.galleryId
    ),
    index("idx_watched_search_new_dedupe").on(
      table.source,
      table.galleryId,
      sql`"found_at" DESC`,
      sql`"id" DESC`
    ),
    // Inbox (unreviewed) lookups stay proportional to the inbox, not the whole feed.
    index("idx_watched_search_new_unreviewed")
      .on(table.source, table.galleryId)
      .where(sql`"reviewed_at" IS NULL`),
    index("idx_watched_search_new_watch_inbox")
      .on(table.searchId, table.source, table.galleryId)
      .where(sql`"reviewed_at" IS NULL`),
    index("idx_watched_search_new_history").on(
      sql`"found_at" DESC`,
      sql`"id" DESC`,
      table.source,
      table.galleryId
    ),
  ]
);

/**
 * Better Editions a Better Edition Search found: one row per gallery on a
 * Doujin Provider, with what a card needs and the Owned Copies it improves on.
 * Scoped to the Kavita server address. Seeing a gallery again updates its row.
 */
export const betterEditionFinds = sqliteTable(
  "better_edition_finds",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    connectionKey: text("connection_key").notNull(),
    source: text("source").notNull(),
    galleryId: text("gallery_id").notNull(),
    title: text("title").notNull(),
    /** The alternate title the search result gave; NULL when it gave none, or no search has said. */
    titleAlt: text("title_alt"),
    artistsJson: text("artists_json").notNull().default("[]"),
    language: text("language"),
    pageCount: integer("page_count"),
    /** The typical size of its pages in pixels; NULL when no search has said. */
    pageWidth: integer("page_width"),
    pageHeight: integer("page_height"),
    /** Raw cover URL; routes make it public on the way out. */
    coverUrl: text("cover_url"),
    /** The gallery's own link, so an ExHentai find keeps pointing at ExHentai. */
    url: text("url"),
    /** ISO 8601 timestamp of the search that first found the gallery. */
    foundAt: text("found_at").notNull(),
    /** ISO 8601 timestamp of the user's dismissal; NULL while the find is waiting. */
    dismissedAt: text("dismissed_at"),
    /** The Owned Copies the gallery improves on, as the Better Edition check reported them (JSON array). */
    ownedCopiesJson: text("owned_copies_json").notNull().default("[]"),
    /**
     * The uncensored Owned Copies whose images showed the gallery's work, by
     * archive path (JSON array): the find is not listed while one of them
     * exists. NULL when no search saw any.
     */
    ownedUncensoredJson: text("owned_uncensored_json"),
  },
  (table) => [
    uniqueIndex("idx_better_edition_finds_unique").on(
      table.connectionKey,
      table.source,
      table.galleryId
    ),
    // Each view of the finds, filtered and in its listed order, without a sort.
    index("idx_better_edition_finds_waiting")
      .on(table.connectionKey, sql`"found_at" DESC`, sql`"id" DESC`)
      .where(sql`"dismissed_at" IS NULL`),
    index("idx_better_edition_finds_dismissed")
      .on(table.connectionKey, sql`"dismissed_at" DESC`, sql`"id" DESC`)
      .where(sql`"dismissed_at" IS NOT NULL`),
  ]
);

/**
 * What a Better Edition Search has searched: when a Doujin Provider last
 * completed the query for one artist of one Owned Copy. Scoped to the Kavita
 * server address. A search skips a query while every copy it covers has a row
 * from the last 30 days that still matches the copy's metadata and was made
 * with the current matching rule.
 */
export const betterEditionSearched = sqliteTable(
  "better_edition_searched",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    connectionKey: text("connection_key").notNull(),
    /** The Doujin Provider. E-Hentai and ExHentai are one provider here. */
    source: text("source").notNull(),
    /** The Owned Copy's archive, as the duplicate-library scan stores its path. */
    archivePath: text("archive_path").notNull(),
    /** The artist the query was for, as the checks compare artist names. */
    artist: text("artist").notNull(),
    /** The copy's title, artists and language when it was searched (JSON array); a change makes the copy new. */
    metadataJson: text("metadata_json").notNull(),
    /** Epoch milliseconds at which the query completed. */
    searchedAt: integer("searched_at").notNull(),
    /** The version of the matching rule the query's results were checked with; NULL from before versions were kept. */
    ruleVersion: integer("rule_version"),
  },
  (table) => [
    uniqueIndex("idx_better_edition_searched_unique").on(
      table.connectionKey,
      table.source,
      table.archivePath,
      table.artist
    ),
    // The memory that still counts on one Kavita server.
    index("idx_better_edition_searched_recent").on(
      table.connectionKey,
      table.searchedAt
    ),
    // Forgetting the copies that no longer exist, on any Kavita server.
    index("idx_better_edition_searched_archive").on(table.archivePath),
  ]
);

/**
 * What a Better Edition Search has seen of the images it compared, so that the
 * next one neither fetches nor reads them again: one row per gallery or
 * archive, holding hashes and sizes, never an image. Written and read only by
 * `services/storedFingerprints.ts`.
 */
export const imageFingerprints = sqliteTable(
  "image_fingerprints",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** A Doujin Provider, or "library" for an archive. */
    source: text("source").notNull(),
    /** The gallery ID, or the archive's path as the duplicate-library scan stores it. */
    itemId: text("item_id").notNull(),
    /** The scan's change stamp of the archive that was read; NULL for a gallery. */
    stamp: text("stamp"),
    /** The `FINGERPRINT_VERSION` the fingerprints were made with. */
    version: integer("version").notNull(),
    /** How many pages it has, once something looked. */
    pageCount: integer("page_count"),
    /** The typical size in pixels of a gallery's pages, once a list stated it, or of an archive's sampled ones, once a search asked. */
    pageWidth: integer("page_width"),
    pageHeight: integer("page_height"),
    /** The fingerprints by image: "cover", or a page's position counted from 0 (JSON object). */
    fingerprintsJson: text("fingerprints_json").notNull(),
    /** Epoch milliseconds of the last search that used the row, give or take a day. */
    usedAt: integer("used_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_image_fingerprints_unique").on(table.source, table.itemId),
    // Forgetting the galleries no search has used for a while.
    index("idx_image_fingerprints_used").on(table.usedAt),
  ]
);

/**
 * Tag/artist profile data for downloaded galleries, powering the daily
 * recommendations. Written when a download resolves its gallery metadata and
 * lazily backfilled for pre-existing downloads, so the recommendation engine
 * never has to re-fetch source metadata it already knows.
 */
export const galleryTags = sqliteTable(
  "gallery_tags",
  {
    /** hitomi | nhentai */
    source: text("source").notNull(),
    galleryId: text("gallery_id").notNull(),
    title: text("title"),
    /** Tag entries as {name, ns} objects; ns is null when the tag is a plain keyword. */
    tagsJson: text("tags_json").notNull().default("[]"),
    artistsJson: text("artists_json").notNull().default("[]"),
    parodiesJson: text("parodies_json").notNull().default("[]"),
    charactersJson: text("characters_json").notNull().default("[]"),
    groupsJson: text("groups_json").notNull().default("[]"),
    language: text("language"),
    fetchedAt: text("fetched_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    uniqueIndex("idx_gallery_tags_unique").on(table.source, table.galleryId),
  ]
);

/**
 * The censorship edition the full tag list of a downloaded gallery states, for
 * galleries whose download may have cut that tag off. A gallery with a row was
 * checked and is never asked for again. Written only by
 * `services/statedEditions.ts`.
 */
export const galleryEditions = sqliteTable(
  "gallery_editions",
  {
    source: text("source").notNull(),
    galleryId: text("gallery_id").notNull(),
    /** uncensored | censored; NULL when the gallery states none, or is gone. */
    edition: text("edition"),
    checkedAt: text("checked_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    uniqueIndex("idx_gallery_editions_unique").on(
      table.source,
      table.galleryId
    ),
  ]
);

export const untaggedArchives = sqliteTable("untagged_archives", {
  path: text("path").primaryKey(),
  stamp: text("stamp").notNull(),
});

export const keyValueStore = sqliteTable("key_value_store", {
  key: text("key").primaryKey(),
  valueJson: text("value_json").notNull(),
});

/** Signed-in browsers. Only a hash of each session token is stored. */
export const authSessions = sqliteTable("auth_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  /** Epoch milliseconds. */
  expiresAt: integer("expires_at").notNull(),
});

export const ownedGalleries = sqliteTable(
  "owned_galleries",
  {
    source: text("source").notNull(),
    galleryId: text("gallery_id").notNull(),
    markedAt: text("marked_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    uniqueIndex("idx_owned_galleries_unique").on(table.source, table.galleryId),
  ]
);

/**
 * User-chosen links from a Doujin Provider gallery to a local .cbz archive on
 * disk (set via "Already have it"). Lets search and duplicate checks recognize
 * the gallery as In library without modifying the archive file.
 */
export const ownedArchiveLinks = sqliteTable(
  "owned_archive_links",
  {
    source: text("source").notNull(),
    galleryId: text("gallery_id").notNull(),
    archivePath: text("archive_path").notNull(),
    title: text("title"),
    linkedAt: text("linked_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    uniqueIndex("idx_owned_archive_links_gallery").on(
      table.source,
      table.galleryId
    ),
    index("idx_owned_archive_links_archive").on(table.archivePath),
  ]
);

/** Explicit recommendation feedback, separate from ownership and taste. */
export const dismissedGalleries = sqliteTable(
  "dismissed_galleries",
  {
    source: text("source").notNull(),
    galleryId: text("gallery_id").notNull(),
    title: text("title"),
    artistsJson: text("artists_json").notNull().default("[]"),
    /** Tag names, or {name, ns} objects since the reason is kept. */
    tagsJson: text("tags_json").notNull().default("[]"),
    /** owned | disliked; NULL when dismissed before the choice existed. */
    reason: text("reason"),
    dismissedAt: text("dismissed_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    uniqueIndex("idx_dismissed_galleries_unique").on(
      table.source,
      table.galleryId
    ),
  ]
);

/** Recently served recommendation payloads, one row per gallery. */
export const recommendationHistory = sqliteTable(
  "recommendation_history",
  {
    source: text("source").notNull(),
    galleryId: text("gallery_id").notNull(),
    servedDate: text("served_date").notNull(),
    servedAt: text("served_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
    itemJson: text("item_json").notNull(),
  },
  (table) => [
    uniqueIndex("idx_recommendation_history_unique").on(
      table.source,
      table.galleryId
    ),
    index("idx_recommendation_history_served").on(table.servedAt),
    index("idx_recommendation_history_served_date").on(table.servedDate),
  ]
);
