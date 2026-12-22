import {
  classifyJobError,
  storedJobErrorCode,
  type JobErrorCode,
} from "./errors.js";
import { oneOf, parseJson } from "../contracts/guards.js";
import { onSettingChange } from "../services/settings.js";
import { readJobPayload, readStateObject } from "./storage.js";
import { JobCancelled, getJobLifecycleHook } from "./lifecycle.js";
import { and, asc, count, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { getDb, schema, type Db } from "../db/index.js";
import { jobRecovery, type JobRecovery } from "./recovery.js";
import {
  isAttentionEligible,
  type AttentionJob,
} from "../contracts/jobAttention.js";
import { needsAttentionSql } from "../db/jobAttention.js";
import { deleteOldest } from "../lib/collections.js";
import { topicRevision } from "../db/revisions.js";
import { onTaskRowChange } from "./revision.js";

export { JobCancelled };

export { JOB_TYPES, isJobType } from "../contracts/jobs.js";
export type {
  JobType,
  JobStatus,
  JobContext,
  JobPayload,
  JobCommand,
} from "../contracts/jobs.js";
import {
  JOB_LOG_LIMIT,
  JOB_STATUSES,
  JOB_TYPES,
  isSampledContext,
  parseJobCommand,
  type JobType,
  type JobStatus,
  type JobContext,
  type JobPayload,
  type JobCommand,
  type JobPayloads,
  type JobExecutionState,
} from "../contracts/jobs.js";

export interface Job {
  id: number;
  type: JobType;
  payload: JobPayload;
  status: JobStatus;
  progressCurrent: number;
  progressTotal: number;
  /**
   * Progress in more detail than the pair above, in a shape the job's type
   * defines. Kept as last reported, whichever way the job settles.
   */
  progressDetail?: unknown;
  result: unknown;
  errorMessage: string | null;
  errorCode?: JobErrorCode | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** When the user dismissed this task from Needs attention (UTC ISO-8601). */
  dismissedAt: string | null;
  recovery?: JobRecovery;
  context?: JobContext;
  validationError?: string;
}

export interface JobLog {
  id: number;
  jobId: number;
  level: string;
  message: string;
  createdAt: string;
}

export type LogFn = (
  level: "info" | "warn" | "error" | "success",
  message: string
) => void;
export interface JobLogEntry {
  level: Parameters<LogFn>[0];
  message: string;
}
export type JobHandler = (
  job: Job,
  log: LogFn,
  signal?: AbortSignal
) => Promise<unknown>;

export class JobConflict extends Error {
  constructor(message = "A sync is already running for this series") {
    super(message);
  }
}

/**
 * Why a task could not be dismissed or restored: it does not exist (404), or
 * it is not failed or completed with warnings (409).
 */
export type AttentionRefusal = { ok: false; reason: "missing" | "ineligible" };

/** Outcome of dismissing a task. */
export type DismissResult =
  { ok: true; dismissedAt: string } | AttentionRefusal;

/** Outcome of restoring a task to Needs attention. */
export type UndismissResult = { ok: true } | AttentionRefusal;

const CONCURRENCY = 2;
/** Hydrated Settled Tasks kept for list polls: a full Task list plus margin. */
const SETTLED_CACHE_LIMIT = 300;
const SETTLED_STATUSES: ReadonlySet<string> = new Set<JobStatus>([
  "completed",
  "failed",
  "cancelled",
]);
/** A target whose name was not known when the Task recorded it. */
const isPlaceholderTarget = (target: { id: number; name: string }) =>
  !target.name.trim() || target.name === `Series #${target.id}`;
/**
 * Affected series a Task records for display. Library-wide Tasks can affect
 * thousands, which made every Task list read and decode a large blob.
 */
const CONTEXT_SERIES_SAMPLE = 50;

/**
 * A context as newly persisted: a large series list becomes a sample plus the
 * full count. Pending ids outside the sample are dropped with their names.
 */
function sampleContext(
  context: JobContext,
  pendingIds: readonly number[] | undefined
): { context: JobContext; pendingIds: number[] | undefined } {
  const total = Math.max(context.seriesCount ?? 0, context.series.length);
  if (total <= CONTEXT_SERIES_SAMPLE)
    return { context, pendingIds: pendingIds && [...pendingIds] };
  const series = context.series.slice(0, CONTEXT_SERIES_SAMPLE);
  const kept = new Set(series.map((target) => target.id));
  return {
    context: { ...context, series, seriesCount: total },
    pendingIds: pendingIds?.filter((id) => kept.has(id)),
  };
}

/** Ids per IN (...) list, well under SQLite's bound-variable limit. */
const ID_CHUNK = 500;
const chunks = <T>(values: T[]): T[][] =>
  Array.from({ length: Math.ceil(values.length / ID_CHUNK) }, (_, index) =>
    values.slice(index * ID_CHUNK, (index + 1) * ID_CHUNK)
  );

interface JobRow {
  id: number;
  type: string;
  payloadJson: string;
  stateJson?: string;
  status: string;
  progressCurrent: number;
  progressTotal: number;
  resultJson: string | null;
  errorMessage: string | null;
  errorCode?: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  dismissedAt?: string | null;
}

function rowToJob(row: JobRow, payload: JobPayload): Job {
  const errorCode = storedJobErrorCode(row.errorCode ?? null);
  return {
    id: row.id,
    type: oneOf(JOB_TYPES, row.type, "job type"),
    payload,
    status: parseJobStatus(row.status),
    progressCurrent: row.progressCurrent,
    progressTotal: row.progressTotal,
    result: parseResult(row.resultJson),
    errorMessage: row.errorMessage,
    errorCode,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    dismissedAt: row.dismissedAt ?? null,
    recovery: jobRecovery({
      status: row.status,
      type: row.type,
      payload: { ...payload },
      errorMessage: row.errorMessage,
      errorCode,
    }),
    context: payload.context,
  };
}

/** A job's recorded result, or null when it has none or it is unreadable. */
function parseResult(resultJson: string | null): unknown {
  return parseJson(resultJson) ?? null;
}

/** A persisted job status; a value outside the known statuses is corrupt data and throws. */
const parseJobStatus = (status: string): JobStatus =>
  oneOf(JOB_STATUSES, status, "job status");

/**
 * A small persistent job queue backed by the SQLite `jobs` / `job_logs`
 * tables. Jobs survive restarts (queued/running are re-pumped on boot) and
 * execute with a bounded concurrency.
 */
class JobQueue {
  constructor() {
    // Any write to a Task row (dismiss, restore, clear, recorded state, ...)
    // drops its hydrated copy, whichever module makes the write.
    onTaskRowChange((id) => this.settled.delete(id));
  }

  clearContextCache(): void {
    this.legacyContexts.clear();
    this.historyNames.clear();
    this.historyId = 0;
    this.settled.clear();
  }

  /**
   * Hydrated Settled Tasks by id, so polls while other Tasks run do not decode
   * their (possibly large) recorded state again. Settled Tasks change only by
   * a write to their row, which evicts them. A Task that still names a series
   * by placeholder also depends on sync history, so it is kept only while
   * that history is unchanged (`historyRevision`).
   */
  private settled = new Map<
    number,
    { job: Job; dismissedAt: string | null; historyRevision?: number }
  >();
  /** The connection the Settled Tasks above were read from. */
  private settledDb: Db | null = null;

  private cachedSettled(head: {
    id: number;
    status: string;
    dismissedAt: string | null;
  }): Job | undefined {
    const entry = this.settled.get(head.id);
    if (
      !entry ||
      entry.job.status !== head.status ||
      entry.dismissedAt !== head.dismissedAt ||
      (entry.historyRevision !== undefined &&
        entry.historyRevision !== topicRevision("sync_history"))
    )
      return undefined;
    return entry.job;
  }

  private rememberSettled(job: Job): void {
    if (!SETTLED_STATUSES.has(job.status)) return;
    const historyRevision = job.context?.series.some(isPlaceholderTarget)
      ? topicRevision("sync_history")
      : undefined;
    this.settled.delete(job.id);
    this.settled.set(job.id, {
      job,
      dismissedAt: job.dismissedAt,
      historyRevision,
    });
    if (this.settled.size > SETTLED_CACHE_LIMIT) deleteOldest(this.settled);
  }
  private handler: JobHandler | null = null;
  private running = 0;
  private pumping = false;
  private cancelRequested = new Set<number>();
  private controllers = new Map<number, AbortController>();
  private settledListeners = new Set<
    (event: { id: number; type: JobType; status: JobStatus }) => void
  >();
  private historyDb: Db | null = null;

  onSettled(
    listener: (event: { id: number; type: JobType; status: JobStatus }) => void
  ): () => void {
    this.settledListeners.add(listener);
    return () => {
      this.settledListeners.delete(listener);
    };
  }

  private emitSettled(event: {
    id: number;
    type: JobType;
    status: JobStatus;
  }): void {
    for (const listener of this.settledListeners) {
      try {
        listener(event);
      } catch {
        /* listener errors must not disrupt queue state */
      }
    }
  }
  private historyId = 0;
  private historyNames = new Map<number, string>();
  private legacyContexts = new Map<number, JobPayload>();

  /** Read only newly appended history, never the full history table on every poll. */
  private refreshHistoryNames(): void {
    const db = getDb();
    if (this.historyDb !== db) {
      this.historyDb = db;
      this.historyId = 0;
      this.historyNames.clear();
    }
    const latest = db
      .select({ id: schema.syncHistory.id })
      .from(schema.syncHistory)
      .orderBy(desc(schema.syncHistory.id))
      .limit(1)
      .get();
    if (!latest || latest.id <= this.historyId) return;
    const rows = db
      .select({
        id: schema.syncHistory.id,
        seriesId: schema.syncHistory.kavitaSeriesId,
        name: schema.syncHistory.seriesTitle,
      })
      .from(schema.syncHistory)
      .where(gt(schema.syncHistory.id, this.historyId))
      .orderBy(asc(schema.syncHistory.id))
      .all();
    for (const row of rows) {
      if (row.name?.trim())
        this.historyNames.set(row.seriesId, row.name.trim());
      this.historyId = row.id;
    }
  }

  /** Local-only recovery for legacy rows and unresolved explicit targets. */
  contextForPayload(payload: JobPayload): JobContext | undefined {
    // A sampled context deliberately leaves most command targets unnamed.
    const ids = isSampledContext(payload.context)
      ? []
      : [
          ...new Set([
            ...(payload.seriesId !== undefined ? [payload.seriesId] : []),
            ...(payload.seriesIds ?? []),
          ]),
        ];
    if (!payload.context && !ids.length && payload.libraryId === undefined)
      return undefined;
    const series = new Map(
      (payload.context?.series ?? []).map((target) => [
        target.id,
        { ...target },
      ])
    );
    for (const id of ids)
      if (!series.has(id)) series.set(id, { id, name: `Series #${id}` });
    if ([...series.values()].some(isPlaceholderTarget)) {
      this.refreshHistoryNames();
      for (const target of series.values()) {
        if (isPlaceholderTarget(target)) {
          target.name =
            this.historyNames.get(target.id) ?? `Series #${target.id}`;
        }
      }
    }
    return {
      ...payload.context,
      series: [...series.values()],
      libraryId: payload.context?.libraryId ?? payload.libraryId,
    };
  }

  private hydrate(row: JobRow): Job {
    const hook = getJobLifecycleHook(row.type);
    // The state column is decoded once here, for both payload and progress detail.
    const decoded = readJobPayload(
      row.type,
      row.payloadJson,
      row.stateJson,
      hook?.hydrateState
    );
    const legacy = this.legacyContexts.get(row.id);
    // decoded.payload is freshly parsed for this call; only the shared cached
    // projection needs a private copy before it is handed out and modified.
    const payload = legacy ? structuredClone(legacy) : decoded.payload;
    const context = this.contextForPayload(payload);
    const previousIds = new Set(
      (payload.context?.series ?? [])
        .filter((target) => target.name !== `Series #${target.id}`)
        .map((target) => target.id)
    );
    if (context && payload.contextPendingSeriesIds === undefined) {
      payload.contextPendingSeriesIds = context.series
        .filter((target) => !previousIds.has(target.id))
        .map((target) => target.id);
    }
    if (context) {
      payload.context = context;
      // Projection only: GET/list never write persistent job state.
      if (!decoded.state.context) {
        this.legacyContexts.set(row.id, payload);
        if (this.legacyContexts.size > 300) deleteOldest(this.legacyContexts);
      }
    }
    const progressDetail = decoded.state.progressDetail;
    return {
      ...rowToJob(row, payload),
      ...(progressDetail === undefined ? {} : { progressDetail }),
      validationError: decoded.validationError,
    };
  }

  /** Append discovered targets, upgrading placeholders but retaining original known names. */
  updateContext(jobId: number, context: JobContext): JobContext | undefined {
    const db = getDb();
    const row = db
      .select({
        type: schema.jobs.type,
        payloadJson: schema.jobs.payloadJson,
        stateJson: schema.jobs.stateJson,
      })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, jobId))
      .get();
    if (!row) return undefined;
    const { payload, state: parsedState } = readJobPayload(
      row.type,
      row.payloadJson,
      row.stateJson ?? "{}"
    );
    const previous = payload.context;
    const series = new Map(
      (previous?.series ?? []).map((target) => [target.id, target])
    );
    const pendingIds = new Set(payload.contextPendingSeriesIds ?? []);
    for (const target of context.series) {
      const known = series.get(target.id);
      if (
        pendingIds.has(target.id) ||
        !known?.name.trim() ||
        known.name === `Series #${target.id}`
      )
        series.set(target.id, target);
      pendingIds.delete(target.id);
    }
    const libraryId =
      previous?.libraryId ?? context.libraryId ?? payload.libraryId;
    const merged = this.contextForPayload({
      ...payload,
      context: {
        series: [...series.values()],
        // A sampled list cannot tell which new targets were already counted.
        seriesCount: previous?.seriesCount,
        libraryId,
        libraryName:
          previous?.libraryName ??
          (libraryId === context.libraryId ? context.libraryName : undefined),
      },
    });
    const sampled = merged && sampleContext(merged, [...pendingIds]);
    payload.context = sampled?.context;
    payload.contextPendingSeriesIds = sampled?.pendingIds ?? [];
    this.legacyContexts.delete(jobId);
    const state = {
      ...parsedState,
      context: payload.context,
      contextPendingSeriesIds: payload.contextPendingSeriesIds,
    };
    db.update(schema.jobs)
      .set({ stateJson: JSON.stringify(state) })
      .where(eq(schema.jobs.id, jobId))
      .run();
    return payload.context;
  }

  /** Drop cached legacy projections after a job-type module updates `state_json` directly. */
  invalidateContextCache(jobIds: number | readonly number[]): void {
    if (typeof jobIds === "number") {
      this.legacyContexts.delete(jobIds);
      return;
    }
    for (const jobId of jobIds) this.legacyContexts.delete(jobId);
  }

  /** Register the function that actually performs each job. */
  registerHandler(h: JobHandler): void {
    this.handler = h;
    void this.pump();
  }

  /** Insert a new job and return its id. */
  enqueue<T extends JobType>(
    type: T,
    payload: JobPayloads[NoInfer<T>] & JobExecutionState,
    extraState?: Record<string, unknown>
  ): number {
    const command = parseJobCommand(type, payload);
    if (
      command.type === "apply-series" &&
      this.hasActiveSeriesJob(command.type, command.payload.seriesId)
    )
      throw new JobConflict();
    // Two Better Edition Searches would compete for the same request limits.
    if (
      command.type === "find-better-editions" &&
      this.hasActiveType(command.type)
    )
      throw new JobConflict(
        "A Better Edition Search is already queued or running. Start another once it has settled, or cancel it first."
      );
    const db = getDb();
    const context = this.contextForPayload(payload);
    if (context) {
      const knownIds = new Set(
        (payload.context?.series ?? [])
          .filter((target) => target.name !== `Series #${target.id}`)
          .map((target) => target.id)
      );
      const sampled = sampleContext(
        context,
        payload.contextPendingSeriesIds ??
          context.series
            .filter((target) => !knownIds.has(target.id))
            .map((target) => target.id)
      );
      payload = {
        ...payload,
        context: sampled.context,
        contextPendingSeriesIds: sampled.pendingIds,
      };
    }
    const hookInitial = getJobLifecycleHook(type)?.initialState?.(payload);
    const state = {
      context: payload.context,
      contextPendingSeriesIds: payload.contextPendingSeriesIds,
      ...hookInitial,
      ...extraState,
    };
    const res = db
      .insert(schema.jobs)
      .values({
        type,
        payloadJson: JSON.stringify(command.payload),
        stateJson: JSON.stringify(state),
        status: "queued",
      })
      .run();
    const id = Number(res.lastInsertRowid);
    this.log(id, "info", `Job enqueued: ${type}`);
    // Approved restore plans and their job must commit before execution starts.
    queueMicrotask(() => void this.pump());
    return id;
  }

  enqueueCommand(
    command: JobCommand,
    state: JobExecutionState = {},
    extraState?: Record<string, unknown>
  ): number {
    return this.enqueue(
      command.type,
      { ...command.payload, ...state },
      extraState
    );
  }

  get(id: number): Job | null {
    const row = getDb()
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.id, id))
      .get();
    return row ? this.hydrate(row) : null;
  }

  /**
   * The newest `limit` Tasks, optionally retaining the latest of a given type.
   * Settled Tasks hydrated by an earlier call are
   * reused without reading their row again, so treat the result as read-only.
   */
  list(limit = 100, includeLatest?: JobType): Job[] {
    const db = getDb();
    if (this.settledDb !== db) {
      this.settledDb = db;
      this.settled.clear();
    }
    const columns = {
      id: schema.jobs.id,
      status: schema.jobs.status,
      dismissedAt: schema.jobs.dismissedAt,
    };
    const heads = db
      .select(columns)
      .from(schema.jobs)
      .orderBy(desc(schema.jobs.id))
      .limit(limit)
      .all();
    // The shared poll also carries the latest search through settlement.
    // Only append it when it fell outside the normal newest-first window.
    const oldest = heads.at(-1);
    if (includeLatest && oldest && heads.length === limit) {
      const latest = db
        .select(columns)
        .from(schema.jobs)
        .where(eq(schema.jobs.type, includeLatest))
        .orderBy(desc(schema.jobs.id))
        .limit(1)
        .get();
      if (latest && latest.id < oldest.id) heads.push(latest);
    }
    const jobs = new Map<number, Job>();
    const missing: number[] = [];
    for (const head of heads) {
      const cached = this.cachedSettled(head);
      if (cached) jobs.set(head.id, cached);
      else missing.push(head.id);
    }
    for (const chunk of chunks(missing))
      for (const row of db
        .select()
        .from(schema.jobs)
        .where(inArray(schema.jobs.id, chunk))
        .all()) {
        const job = this.hydrate(row);
        this.rememberSettled(job);
        jobs.set(row.id, job);
      }
    return heads.flatMap((head) => jobs.get(head.id) ?? []);
  }

  latest(type: JobType): Job | null {
    const row = getDb()
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.type, type))
      .orderBy(desc(schema.jobs.id))
      .limit(1)
      .get();
    return row ? this.hydrate(row) : null;
  }

  /** Timestamp of the newest job of a type without decoding payload/state blobs. */
  latestCreatedAt(type: JobType): string | null {
    const row = getDb()
      .select({ createdAt: schema.jobs.createdAt })
      .from(schema.jobs)
      .where(eq(schema.jobs.type, type))
      .orderBy(desc(schema.jobs.id))
      .limit(1)
      .get();
    return row?.createdAt ?? null;
  }

  /** Queued or running jobs restricted to the given types (backed by idx_jobs_active). */
  activeByTypes(types: JobType[]): Job[] {
    if (!types.length) return [];
    const rows = getDb()
      .select()
      .from(schema.jobs)
      .where(
        and(
          inArray(schema.jobs.type, types),
          inArray(schema.jobs.status, ["queued", "running"])
        )
      )
      .all();
    return rows.map((row) => this.hydrate(row));
  }

  /** Whether any job of this type is queued or running, without hydrating rows. */
  hasActiveType(type: JobType): boolean {
    return !!getDb()
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.type, type),
          inArray(schema.jobs.status, ["queued", "running"])
        )
      )
      .limit(1)
      .get();
  }

  /** Active-job conflict check for one series, decoding only that type's payloads. */
  private hasActiveSeriesJob(
    type: JobType,
    seriesId: number | undefined
  ): boolean {
    return getDb()
      .select({
        type: schema.jobs.type,
        payloadJson: schema.jobs.payloadJson,
        stateJson: schema.jobs.stateJson,
      })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.type, type),
          inArray(schema.jobs.status, ["queued", "running"])
        )
      )
      .all()
      .some(
        (row) =>
          readJobPayload(row.type, row.payloadJson, row.stateJson).payload
            .seriesId === seriesId
      );
  }

  /** Jobs that are queued or currently running. */
  active(): Job[] {
    const rows = getDb()
      .select()
      .from(schema.jobs)
      .where(inArray(schema.jobs.status, ["queued", "running"]))
      .all();
    return rows.map((row) => this.hydrate(row));
  }

  /** Count of queued or running jobs without hydrating payloads. */
  activeCount(): number {
    return (
      getDb()
        .select({ n: count() })
        .from(schema.jobs)
        .where(inArray(schema.jobs.status, ["queued", "running"]))
        .get()?.n ?? 0
    );
  }

  /**
   * Request cancellation of an active job. Queued jobs are cancelled
   * immediately; running jobs stop at their next checkpoint. Returns false if
   * the job does not exist or is already finished.
   */
  cancel(id: number): boolean {
    const job = this.get(id);
    if (!job) return false;
    if (job.status === "queued") {
      // Conditional update: the job may be claimed as running between the read
      // and the write — in that case fall through to the checkpoint path.
      const res = getDb()
        .update(schema.jobs)
        .set({ status: "cancelled", finishedAt: new Date().toISOString() })
        .where(and(eq(schema.jobs.id, id), eq(schema.jobs.status, "queued")))
        .run();
      if (res.changes > 0) {
        this.log(id, "info", "Job cancelled before start");
        const hook = getJobLifecycleHook(job.type);
        hook?.onSettled?.(id, "cancelled", "Cancelled before start");
        hook?.onStopped?.(id, "cancelled");
        this.emitSettled({ id, type: job.type, status: "cancelled" });
        return true;
      }
    }
    const current = this.get(id);
    if (current?.status === "running") {
      this.cancelRequested.add(id);
      this.controllers.get(id)?.abort(new JobCancelled());
      this.log(
        id,
        "info",
        "Cancellation requested; stopping at next checkpoint"
      );
      getJobLifecycleHook(current.type)?.onStopped?.(id, "cancelled");
      return true;
    }
    return false;
  }

  /**
   * Retry a failed job by copying its type + payload into a NEW queued
   * job row; the original stays as history. Returns the new id, or null when
   * the job is missing or not in a failed state.
   */
  retryJob(id: number): number | null {
    const job = this.get(id);
    if (!job || job.status !== "failed") return null;
    const hook = getJobLifecycleHook(job.type);
    if (hook?.retryable === false) return null;
    const carriedState = hook?.stateForRetry?.(job);
    const newId = this.enqueue(job.type, job.payload, carriedState);
    this.log(id, "info", `Retried as job #${newId}`);
    return newId;
  }

  /**
   * Dismiss a failed or completed-with-warnings task from Needs attention.
   * Idempotent: an already-dismissed task keeps its original time. Only
   * `dismissed_at` changes; status, result, state, error and logs stay as
   * recorded.
   */
  dismiss(id: number): DismissResult {
    const db = getDb();
    const row = this.attentionRow(id);
    if (!row) return { ok: false, reason: "missing" };
    if (!isAttentionEligible(row)) return { ok: false, reason: "ineligible" };
    if (row.dismissedAt) return { ok: true, dismissedAt: row.dismissedAt };
    const dismissedAt = new Date().toISOString();
    // Guarded by status so a concurrent transition never dismisses other work.
    db.update(schema.jobs)
      .set({ dismissedAt })
      .where(
        and(
          eq(schema.jobs.id, id),
          eq(schema.jobs.status, row.status),
          isNull(schema.jobs.dismissedAt)
        )
      )
      .run();
    const current = this.attentionRow(id);
    if (!current) return { ok: false, reason: "missing" };
    if (!isAttentionEligible(current) || !current.dismissedAt)
      return { ok: false, reason: "ineligible" };
    return { ok: true, dismissedAt: current.dismissedAt };
  }

  /**
   * Dismiss every task that needs attention, across the whole jobs table (not
   * only the loaded list). Already-dismissed tasks keep their original time.
   * Returns how many tasks were newly dismissed.
   */
  dismissAll(): number {
    return getDb()
      .update(schema.jobs)
      .set({ dismissedAt: new Date().toISOString() })
      .where(needsAttentionSql)
      .run().changes;
  }

  /**
   * Restore a dismissed task to Needs attention. Idempotent: a task that is
   * not dismissed succeeds unchanged. Only `dismissed_at` changes.
   */
  undismiss(id: number): UndismissResult {
    const row = this.attentionRow(id);
    if (!row) return { ok: false, reason: "missing" };
    if (!isAttentionEligible(row)) return { ok: false, reason: "ineligible" };
    if (row.dismissedAt)
      getDb()
        .update(schema.jobs)
        .set({ dismissedAt: null })
        .where(and(eq(schema.jobs.id, id), eq(schema.jobs.status, row.status)))
        .run();
    return { ok: true };
  }

  /** The columns that decide whether a task needs attention, without hydrating it. */
  private attentionRow(id: number): AttentionJob | null {
    const row = getDb()
      .select({
        status: schema.jobs.status,
        resultJson: schema.jobs.resultJson,
        dismissedAt: schema.jobs.dismissedAt,
      })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, id))
      .get();
    if (!row) return null;
    return {
      status: parseJobStatus(row.status),
      result: parseResult(row.resultJson),
      dismissedAt: row.dismissedAt,
    };
  }

  /** Remove failed history and its logs atomically; never delete active or successful work. */
  async clearFailed(id?: number): Promise<number> {
    const db = getDb();
    const jobs = schema.jobs;
    const failed = eq(jobs.status, "failed");
    const rows = db
      .select({ id: jobs.id, type: jobs.type })
      .from(jobs)
      .where(and(failed, id === undefined ? undefined : eq(jobs.id, id)))
      .all();
    const candidates = new Map<number, string>();
    const guarded: number[] = [];
    for (const row of rows) {
      if (getJobLifecycleHook(row.type)?.canClearFailed) guarded.push(row.id);
      else candidates.set(row.id, row.type);
    }

    // Only guarded types need their retained evidence. Check one Task at a
    // time as the hook already checks its archives concurrently.
    const evidence = (ids: number[]) =>
      db
        .select({
          id: jobs.id,
          type: jobs.type,
          payloadJson: jobs.payloadJson,
          stateJson: jobs.stateJson,
        })
        .from(jobs)
        .where(and(failed, inArray(jobs.id, ids)))
        .all();
    const checked = new Map<
      number,
      { type: string; payloadJson: string; stateJson: string }
    >();
    for (const chunk of chunks(guarded))
      for (const row of evidence(chunk))
        if (await getJobLifecycleHook(row.type)?.canClearFailed?.(row))
          checked.set(row.id, row);

    if (!candidates.size && !checked.size) return 0;
    return db.transaction((tx) => {
      // A retry can replace retained evidence while the disk checks await.
      // Only remove the exact failed attempts we inspected.
      for (const chunk of chunks([...checked.keys()]))
        for (const row of evidence(chunk)) {
          const prior = checked.get(row.id);
          if (
            prior?.type === row.type &&
            prior.payloadJson === row.payloadJson &&
            prior.stateJson === row.stateJson
          )
            candidates.set(row.id, row.type);
        }
      let removed = 0;
      for (const chunk of chunks([...candidates.keys()])) {
        const failedIds = tx
          .select({ id: jobs.id, type: jobs.type })
          .from(jobs)
          .where(and(inArray(jobs.id, chunk), failed))
          .all()
          .filter((row) => candidates.get(row.id) === row.type)
          .map((row) => row.id);
        if (!failedIds.length) continue;
        tx.delete(schema.taskMatches)
          .where(inArray(schema.taskMatches.jobId, failedIds))
          .run();
        tx.delete(schema.jobLogs)
          .where(inArray(schema.jobLogs.jobId, failedIds))
          .run();
        removed += tx
          .delete(schema.jobs)
          .where(inArray(schema.jobs.id, failedIds))
          .run().changes;
      }
      return removed;
    });
  }

  /**
   * Startup recovery: jobs still marked 'running' were orphaned by a crash or
   * restart (no process is executing them). Mark them failed so the UI shows
   * no ghosts and notify job-type hooks so owned resources are released.
   */
  interruptRunningJobs(): number {
    const db = getDb();
    const interrupted = db
      .update(schema.jobs)
      .set({
        status: "failed",
        errorMessage: "Interrupted by server restart",
        finishedAt: new Date().toISOString(),
      })
      .where(eq(schema.jobs.status, "running"))
      .returning({ id: schema.jobs.id, type: schema.jobs.type })
      .all();
    for (const job of interrupted) {
      getJobLifecycleHook(job.type)?.onStopped?.(job.id, "interrupted");
    }
    return interrupted.length;
  }

  /** Whether cancellation has been requested for a running job. */
  isCancelRequested(id: number): boolean {
    return this.cancelRequested.has(id);
  }

  setProgress(jobId: number, current: number, total: number): void {
    getDb()
      .update(schema.jobs)
      .set({ progressCurrent: current, progressTotal: total })
      .where(eq(schema.jobs.id, jobId))
      .run();
  }

  /**
   * Store a job's progress pair and its detailed progress in one write, so a
   * reader never sees counts from one report beside detail from another.
   * Unlike a result, the detail stays with the job when the job is cancelled
   * or fails.
   */
  setProgressWithDetail(
    jobId: number,
    current: number,
    total: number,
    detail: unknown
  ): void {
    getDb().transaction((tx) => {
      const row = tx
        .select({ stateJson: schema.jobs.stateJson })
        .from(schema.jobs)
        .where(eq(schema.jobs.id, jobId))
        .get();
      if (!row) return;
      const state = {
        ...readStateObject(row.stateJson ?? "{}"),
        progressDetail: detail,
      };
      tx.update(schema.jobs)
        .set({
          progressCurrent: current,
          progressTotal: total,
          stateJson: JSON.stringify(state),
        })
        .where(eq(schema.jobs.id, jobId))
        .run();
    });
  }

  /**
   * The newest `limit` log lines of one job, oldest first. With `afterLogId`,
   * only lines newer than that log id, so a watcher can fetch just the tail.
   */
  logs(
    jobId: number,
    {
      limit = JOB_LOG_LIMIT,
      afterLogId,
    }: { limit?: number; afterLogId?: number } = {}
  ): JobLog[] {
    return getDb()
      .select()
      .from(schema.jobLogs)
      .where(
        afterLogId === undefined
          ? eq(schema.jobLogs.jobId, jobId)
          : and(
              eq(schema.jobLogs.jobId, jobId),
              gt(schema.jobLogs.id, afterLogId)
            )
      )
      .orderBy(desc(schema.jobLogs.id))
      .limit(limit)
      .all()
      .toReversed();
  }

  recentLogs(limit = 300): JobLog[] {
    return getDb()
      .select()
      .from(schema.jobLogs)
      .orderBy(desc(schema.jobLogs.id))
      .limit(limit)
      .all()
      .toReversed();
  }

  log(jobId: number, level: string, message: string): void {
    getDb().insert(schema.jobLogs).values({ jobId, level, message }).run();
  }

  /** Write several log lines of one job in one transaction, in order. */
  logBatch(jobId: number, entries: readonly JobLogEntry[]): void {
    if (!entries.length) return;
    getDb().transaction((tx) => {
      for (const { level, message } of entries)
        tx.insert(schema.jobLogs).values({ jobId, level, message }).run();
    });
  }

  private claimNext(): Job | null {
    const db = getDb();
    const row = db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.status, "queued"))
      .orderBy(asc(schema.jobs.id))
      .limit(1)
      .get();
    if (!row) return null;
    db.update(schema.jobs)
      .set({ status: "running", startedAt: new Date().toISOString() })
      .where(eq(schema.jobs.id, row.id))
      .run();
    return this.hydrate({ ...row, status: "running" });
  }

  private async pump(): Promise<void> {
    if (this.pumping || !this.handler) return;
    this.pumping = true;
    try {
      while (this.running < CONCURRENCY) {
        const next = this.claimNext();
        if (!next) break;
        this.running++;
        void this.process(next);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async process(job: Job): Promise<void> {
    const db = getDb();
    const log: LogFn = (level, message) => this.log(job.id, level, message);
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    let terminalStatus: "completed" | "cancelled" | "failed" = "failed";
    let terminalError: string | undefined;
    try {
      if (!this.handler) throw new Error("No job handler registered");
      log("info", `Starting ${job.type}`);
      if (job.validationError)
        throw new Error(
          `Invalid persisted job command: ${job.validationError}`
        );
      parseJobCommand(job.type, job.payload);
      const result = await this.handler(job, log, controller.signal);
      db.update(schema.jobs)
        .set({
          status: "completed",
          resultJson: result === undefined ? null : JSON.stringify(result),
          finishedAt: new Date().toISOString(),
        })
        .where(eq(schema.jobs.id, job.id))
        .run();
      terminalStatus = "completed";
      this.log(job.id, "success", `Completed ${job.type}`);
    } catch (e) {
      if (e instanceof JobCancelled) {
        db.update(schema.jobs)
          .set({ status: "cancelled", finishedAt: new Date().toISOString() })
          .where(eq(schema.jobs.id, job.id))
          .run();
        terminalStatus = "cancelled";
        this.log(job.id, "info", `Cancelled ${job.type}`);
      } else {
        const message = e instanceof Error ? e.message : String(e);
        db.update(schema.jobs)
          .set({
            status: "failed",
            errorMessage: message,
            errorCode: classifyJobError(message),
            finishedAt: new Date().toISOString(),
          })
          .where(eq(schema.jobs.id, job.id))
          .run();
        terminalStatus = "failed";
        terminalError = message;
        this.log(job.id, "error", message);
      }
    } finally {
      const hook = getJobLifecycleHook(job.type);
      hook?.onSettled?.(job.id, terminalStatus, terminalError);
      if (terminalStatus === "failed" || terminalStatus === "cancelled") {
        hook?.onStopped?.(job.id, terminalStatus);
      }
      this.cancelRequested.delete(job.id);
      this.controllers.delete(job.id);
      this.running--;
      this.emitSettled({ id: job.id, type: job.type, status: terminalStatus });
      void this.pump();
    }
  }
}

export const jobQueue = new JobQueue();
onSettingChange("kavita-connection", () => jobQueue.clearContextCache());
