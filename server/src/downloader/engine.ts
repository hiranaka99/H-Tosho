import { pathContains } from "../lib/paths.js";
import { archiveMutations, archiveResourceAsync } from "../lib/mutations.js";
import { downloadPages } from "./transfer.js";
import {
  DownloadPausedError,
  DownloadShutdownError,
  wakePaused,
  type RunContext,
  type LiveFields,
} from "./runtime.js";
import {
  isTransientError,
  retryTransient,
  classifyDownloadError,
  errorRetryAfterMs,
} from "./requests.js";
import {
  DOWNLOAD_OUTPUT_FORMATS,
  downloadState,
  MAX_AUTO_RETRIES,
  parseDownloadStatus,
  storedDownloadErrorCode,
  type DownloadTask,
  type DownloadStatus,
} from "../contracts/downloads.js";
export type { DownloadTask, DownloadStatus } from "../contracts/downloads.js";
import { queueDownloadedMatchDiscovery } from "../services/downloadDiscovery.js";
import { invalidateBetterEditionFinds } from "../services/betterEditionFindsCache.js";
import {
  recordGalleryIdentity,
  noteDownloadedArchive,
  resolveDuplicateGallery,
} from "../services/galleryDuplicates.js";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDb, getTmpDir, schema } from "../db/index.js";
import { mapLimit } from "../lib/http.js";
import { generateComicInfoXml } from "./comicinfo.js";
import { buildZipFromFiles } from "./zip.js";
import {
  galleryArchivePath,
  galleryFolderPath,
  mergeFolderPath,
} from "./util.js";
import { getDoujinProvider } from "./providers.js";
import { saveDownloadThumbnail } from "./thumbnails.js";
import type { DoujinGallery } from "./types.js";
import { parseDoujinSource, type DoujinSource } from "../contracts/doujin.js";
import { errnoCode, isOneOf } from "../contracts/guards.js";
import {
  doujinFeaturesOn,
  getDownloaderSettings,
  type DownloaderSettings,
} from "../services/settings.js";
import { recordGalleryTags } from "../services/recommendations.js";
import { guardDownloadPublication } from "./publishGuard.js";

/**
 * Doujinshi download queue engine.
 *
 * Manages gallery download jobs with a small state machine
 * (queued -> downloading -> completed | failed | paused), bounded concurrency,
 * per-request rate limiting, and live progress tracking at both the page and
 * byte level (streaming each image so speed/bytes update in real time). Output
 * is written into a per-doujin subfolder of the configured download location —
 * either a `.cbz` archive or a raw image folder + ComicInfo.xml.
 *
 * Live updates are fanned out to in-process subscribers (used by the SSE
 * endpoint) while being persisted to SQLite on a throttled cadence so REST
 * polling clients stay fresh without hammering the database.
 */

/** Progressive task-level auto-retry delays (ms) for transient failures. */
const AUTO_RETRY_DELAYS_MS = [30_000, 60_000, 180_000];

const SQLITE_ID_CHUNK = 500;

function runIdChunks<T>(ids: number[], fn: (chunk: number[]) => T[]): T[] {
  if (ids.length <= SQLITE_ID_CHUNK) return fn(ids);
  return getDb().transaction(() => {
    const out: T[] = [];
    for (let i = 0; i < ids.length; i += SQLITE_ID_CHUNK) {
      out.push(...fn(ids.slice(i, i + SQLITE_ID_CHUNK)));
    }
    return out;
  });
}
const MAX_AUTO_RETRY_DELAY_MS = 5 * 60_000;
/** Age margin before a staging dir is treated as left by a previous process. */
const STAGING_MTIME_MARGIN_MS = 10_000;
/** Per-task progress broadcast interval, matching the browser's progress fold interval. */
const PROGRESS_BROADCAST_MS = 200;

/**
 * Replace a published file with a staged file without relying on POSIX rename
 * semantics. Windows refuses `rename(staged, destination)` when destination
 * already exists, which made retries and re-downloads fail at the final
 * publish step. Keep the previous file until the staged replacement has been
 * put in place, and restore it if that step fails. The backup name does not
 * derive from the destination's, which may already use the whole name limit.
 */
async function replacePublishedFile(
  staged: string,
  destination: string
): Promise<void> {
  let backup: string | null = null;
  try {
    await fs.promises.access(destination);
    backup = path.join(
      path.dirname(destination),
      `.htosho-backup-${randomUUID()}`
    );
    await fs.promises.rename(destination, backup);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
  }
  try {
    await fs.promises.rename(staged, destination);
  } catch (error) {
    if (backup) await fs.promises.rename(backup, destination).catch(() => {});
    throw error;
  }
  if (backup) await fs.promises.rm(backup, { force: true }).catch(() => {});
}

/** Keep the scratch page available for retries until the folder is published. */
async function stageFolderPage(source: string, staged: string): Promise<void> {
  try {
    await fs.promises.link(source, staged);
  } catch (error) {
    if (
      !isOneOf(
        ["EXDEV", "ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS"],
        errnoCode(error)
      )
    )
      throw error;
    await fs.promises.copyFile(source, staged);
  }
}

/** Live task subscriber; `serialized()` is the shared, memoized JSON of `task`. */
export type TaskListener = (
  task: DownloadTask,
  serialized: () => string
) => void;

interface DownloadRow {
  id: number;
  source: string;
  galleryId: string;
  sourceUrl: string | null;
  title: string | null;
  status: string;
  progressCurrent: number;
  progressTotal: number;
  speed: number | null;
  currentFile: string | null;
  bytesCurrent: number;
  bytesTotal: number;
  outputFormat: string;
  outputPath: string | null;
  mergeFolder: string | null;
  chapterNumber: number | null;
  mergeJobId?: number | null;
  priority: number;
  errorMessage: string | null;
  phase: string | null;
  errorCode: string | null;
  retryAt: string | null;
  retryCount: number;
  attempt: number;
  revision: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

function rowToTask(row: DownloadRow): DownloadTask {
  const status = parseDownloadStatus(row.status);
  const errorCode = storedDownloadErrorCode(row.errorCode);
  return {
    id: row.id,
    source: parseDoujinSource(row.source),
    galleryId: row.galleryId,
    sourceUrl: row.sourceUrl ?? null,
    title: row.title,
    status,
    progressCurrent: row.progressCurrent,
    progressTotal: row.progressTotal,
    speed: row.speed,
    currentFile: row.currentFile,
    bytesCurrent: row.bytesCurrent ?? 0,
    bytesTotal: row.bytesTotal ?? 0,
    outputFormat: isOneOf(DOWNLOAD_OUTPUT_FORMATS, row.outputFormat)
      ? row.outputFormat
      : "cbz",
    outputPath: row.outputPath,
    mergeFolder: row.mergeFolder ?? null,
    chapterNumber: row.chapterNumber ?? null,
    mergeJobId: row.mergeJobId ?? null,
    priority: row.priority ?? 0,
    phase:
      row.phase === "resolving" ||
      row.phase === "downloading" ||
      row.phase === "packing"
        ? row.phase
        : null,
    errorMessage: row.errorMessage,
    errorCode,
    retryAt: row.retryAt,
    retryCount: row.retryCount,
    attempt: row.attempt,
    revision: row.revision,
    state: downloadState({
      status,
      errorCode,
      retryAt: row.retryAt,
      retryCount: row.retryCount,
      phase: row.phase,
      progressTotal: row.progressTotal,
    }),
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
  };
}

/** A run that must not report progress any more: cancelled, paused, stopped or shutting down. */
function runHalted(run: RunContext | undefined): boolean {
  return (
    !!run && (run.cancelled || run.paused || run.shuttingDown || run.stopped)
  );
}

export class DownloadQueue {
  private running = 0;
  private pumping = false;
  private shuttingDown = false;
  /** id -> live run context (used for cancel/pause/shutdown of in-flight jobs). */
  private activeRuns = new Map<number, RunContext>();
  /** In-flight process() promises tracked for graceful shutdown. */
  private runPromises = new Set<Promise<void>>();
  /** id -> freshest in-memory task snapshot (source of truth while a run is active). */
  private live = new Map<number, DownloadTask>();
  /** id -> last SSE broadcast timestamp (ms) for throttling. */
  private lastBroadcast = new Map<number, number>();
  /** id -> pending broadcast of progress held back by the throttle. */
  private heldProgress = new Map<number, NodeJS.Timeout>();
  /** id -> last DB persist timestamp (ms) for throttling. */
  private lastWrite = new Map<number, number>();
  /** id -> pending cooldown timer that will re-queue the task. */
  private retryTimers = new Map<number, NodeJS.Timeout>();
  private listeners = new Set<TaskListener>();
  private removalListeners = new Set<(ids: number[]) => void>();
  private started = false;
  /** Process start (ms): staging dirs older than this belong to a dead process. */
  private startedAt = 0;
  private settingsProvider: () => DownloaderSettings;
  /** While true, queued downloads stay queued; running ones finish. */
  private held: () => boolean;

  constructor(
    settingsProvider: () => DownloaderSettings,
    held: () => boolean = () => false
  ) {
    this.settingsProvider = settingsProvider;
    this.held = held;
  }
  /** Recover persistent queue state after process startup, clean orphans, then run queued work. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();
    this.shuttingDown = false;
    // A previous process may have died mid-download. Its partial page files are
    // still in the task's tmpDir, so re-queue instead of failing — the run
    // resumes from the first missing page file.
    getDb()
      .update(schema.downloadQueue)
      .set({
        status: "queued",
        speed: null,
        currentFile: null,
        phase: null,
        errorMessage: null,
        errorCode: null,
        retryAt: null,
        startedAt: null,
        revision: sql`${schema.downloadQueue.revision} + 1`,
      })
      .where(eq(schema.downloadQueue.status, "downloading"))
      .run();
    // Cooldowns are durable; restart does not strand retryable failures.
    for (const row of getDb()
      .select()
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.status, "failed"))
      .all()) {
      if (row.retryAt)
        this.armRetry(
          row.id,
          Math.max(0, Date.parse(row.retryAt) - Date.now())
        );
    }
    void this.cleanupOrphanedWork();
    void this.pump();
  }

  /** Respond to updated settings (e.g. increased maxConcurrentDownloads, or no longer held). */
  onSettingsChanged(): void {
    if (this.shuttingDown) return;
    void this.pump();
  }

  /**
   * Gracefully wind down active downloads on process shutdown: stop claiming new
   * work, cancel retry timers, and abort non-committing runs so partial page files
   * and `page-names.json` flush cleanly while rows return to `queued` for the next boot.
   */
  async shutdown(timeoutMs = 1500): Promise<void> {
    this.shuttingDown = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const run of this.activeRuns.values()) {
      if (run.committing) continue;
      run.shuttingDown = true;
      run.stopped = true;
      run.controller.abort(new DownloadShutdownError());
      wakePaused(run);
    }
    if (this.runPromises.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(this.runPromises),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Best-effort startup sweep for leftover staging dirs and scratch folders from crashed runs. */
  private async cleanupOrphanedWork(): Promise<void> {
    try {
      const db = getDb();
      const keptIds = new Set(
        db
          .select({ id: schema.downloadQueue.id })
          .from(schema.downloadQueue)
          .where(ne(schema.downloadQueue.status, "completed"))
          .all()
          .map((row) => String(row.id))
      );
      const downloadsTmp = path.join(getTmpDir(), "downloads");
      try {
        const entries = await fs.promises.readdir(downloadsTmp, {
          withFileTypes: true,
        });
        for (const entry of entries) {
          if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
          if (
            keptIds.has(entry.name) ||
            this.activeRuns.has(Number(entry.name))
          )
            continue;
          await fs.promises
            .rm(path.join(downloadsTmp, entry.name), {
              recursive: true,
              force: true,
            })
            .catch(() => {});
        }
      } catch {
        /* tmp dir may not exist yet */
      }
      const downloadDir = this.settingsProvider().downloadDirectory?.trim();
      if (downloadDir) {
        const base = path.resolve(downloadDir);
        try {
          const entries = await fs.promises.readdir(base, {
            withFileTypes: true,
          });
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (
              !entry.name.startsWith(".htosho-download-") &&
              !entry.name.startsWith(".htosho-zip-")
            )
              continue;
            // Downloads resumed at startup stage here concurrently. With no
            // run active nothing can be live; otherwise only a directory last
            // modified clearly before this process started (margin covers
            // coarse filesystem timestamps, e.g. FAT's 2 s) is a dead one.
            const full = path.join(base, entry.name);
            if (this.activeRuns.size > 0) {
              const st = await fs.promises.stat(full).catch(() => null);
              if (!st || st.mtimeMs >= this.startedAt - STAGING_MTIME_MARGIN_MS)
                continue;
            }
            await fs.promises
              .rm(full, { recursive: true, force: true })
              .catch(() => {});
          }
        } catch {
          /* output dir may not exist yet */
        }
      }
    } catch {
      /* orphan cleanup is strictly best-effort */
    }
  }

  // ---------------- Live update fan-out (SSE) ----------------

  /**
   * Subscribe to live task updates. Returns an unsubscribe function. The
   * second argument returns `JSON.stringify(task)`, computed at most once per
   * broadcast and shared by every subscriber (e.g. one per SSE client).
   */
  subscribe(listener: TaskListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private broadcast(task: DownloadTask): void {
    if (this.listeners.size === 0) return;
    let json: string | undefined;
    const serialized = (): string => (json ??= JSON.stringify(task));
    for (const l of this.listeners) {
      try {
        l(task, serialized);
      } catch {
        /* a misbehaving listener must never break the pipeline */
      }
    }
  }

  /** Subscribe to removed task ids, including bulk history clears. */
  subscribeRemovals(listener: (ids: number[]) => void): () => void {
    this.removalListeners.add(listener);
    return () => this.removalListeners.delete(listener);
  }

  private broadcastRemovals(ids: number[]): void {
    if (ids.length === 0) return;
    for (const listener of this.removalListeners) {
      try {
        listener(ids);
      } catch {
        /* subscribers cannot interrupt queue mutations */
      }
    }
  }

  // ---------------- CRUD / state machine ----------------

  enqueue(
    source: DoujinSource,
    galleryId: string,
    title: string | null,
    outputFormat?: "cbz" | "folder",
    mergeFolder?: string,
    chapterNumber?: number,
    priority?: number,
    mergeJobId?: number,
    sourceUrl?: string
  ): number {
    const db = getDb();
    const createdRow = db
      .insert(schema.downloadQueue)
      .values({
        source,
        galleryId,
        title,
        status: "queued",
        progressCurrent: 0,
        progressTotal: 0,
        outputFormat: outputFormat ?? this.settingsProvider().format,
        mergeFolder: mergeFolder ?? null,
        chapterNumber: chapterNumber ?? null,
        priority: priority ?? 0,
        mergeJobId: mergeJobId ?? null,
        sourceUrl: sourceUrl ?? null,
        revision: 1,
      })
      .returning()
      .get();
    const id = createdRow.id;
    this.broadcast(rowToTask(createdRow));
    void this.pump();
    return id;
  }

  /** Raw read from SQLite (no live overlay). */
  private readRow(id: number): DownloadTask | null {
    const row = getDb()
      .select()
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.id, id))
      .get();
    return row ? rowToTask(row) : null;
  }

  private overlayLive(base: DownloadTask): DownloadTask {
    const live = this.live.get(base.id);
    if (!live) return base;
    const task = { ...base, ...pickLiveFields(live) };
    return { ...task, state: downloadState(task) };
  }

  /** Task with any fresher in-memory progress fields overlaid on the DB row. */
  get(id: number): DownloadTask | null {
    const base = this.readRow(id);
    return base ? this.overlayLive(base) : null;
  }

  list(limit = 100): DownloadTask[] {
    const rows = getDb()
      .select()
      .from(schema.downloadQueue)
      .orderBy(desc(schema.downloadQueue.id))
      .limit(limit)
      .all();
    return rows.map((row) => this.overlayLive(rowToTask(row)));
  }

  /**
   * The manager's working set: every unsettled or failed task (they need the
   * user or are still moving, so a history cap must never hide them) plus the
   * most recently finished completed tasks. Older completed rows are paged
   * through {@link completedHistory}.
   */
  listForManager(completedLimit = 100): DownloadTask[] {
    const db = getDb();
    const open = db
      .select()
      .from(schema.downloadQueue)
      .where(
        inArray(schema.downloadQueue.status, [
          "queued",
          "downloading",
          "paused",
          "failed",
        ])
      )
      .orderBy(desc(schema.downloadQueue.id))
      .limit(2000)
      .all();
    const completed = db
      .select()
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.status, "completed"))
      .orderBy(
        desc(schema.downloadQueue.finishedAt),
        desc(schema.downloadQueue.id)
      )
      .limit(completedLimit)
      .all();
    return [...open, ...completed]
      .toSorted((a, b) => b.id - a.id)
      .map((row) => this.overlayLive(rowToTask(row)));
  }

  /** One page of completed history, newest finish first, with the full count. */
  completedHistory(
    offset: number,
    limit: number
  ): { items: DownloadTask[]; total: number } {
    const db = getDb();
    const items = db
      .select()
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.status, "completed"))
      .orderBy(
        desc(schema.downloadQueue.finishedAt),
        desc(schema.downloadQueue.id)
      )
      .limit(limit)
      .offset(offset)
      .all()
      .map((row) => this.overlayLive(rowToTask(row)));
    const total =
      db
        .select({ n: count() })
        .from(schema.downloadQueue)
        .where(eq(schema.downloadQueue.status, "completed"))
        .get()?.n ?? 0;
    return { items, total };
  }

  /** Count of currently in-flight (downloading) tasks. */
  activeCount(): number {
    return this.running;
  }

  /** Count of queued or downloading tasks across the full queue table. */
  activeOrQueuedCount(): number {
    return (
      getDb()
        .select({ n: count() })
        .from(schema.downloadQueue)
        .where(inArray(schema.downloadQueue.status, ["downloading", "queued"]))
        .get()?.n ?? 0
    );
  }

  /** True while this process still owns network or filesystem work for a task. */
  isRunning(id: number): boolean {
    return this.activeRuns.has(id);
  }

  /** Atomic monotonic revision expression across both persisted DB and in-memory live snapshots. */
  private revisionExpr(id: number) {
    const liveRev = this.live.get(id)?.revision ?? 0;
    return sql<number>`max(COALESCE(${schema.downloadQueue.revision}, 0), ${liveRev}) + 1`;
  }

  /** Capture the freshest page/byte counts (without stale speed/phase) before leaving a live run. */
  private snapshotProgress(id: number):
    | {
        progressCurrent: number;
        progressTotal: number;
        bytesCurrent: number;
        bytesTotal: number;
      }
    | undefined {
    const live = this.live.get(id);
    if (!live) return undefined;
    return {
      progressCurrent: live.progressCurrent,
      progressTotal: live.progressTotal,
      bytesCurrent: live.bytesCurrent,
      bytesTotal: live.bytesTotal,
    };
  }

  private setStatus(
    id: number,
    status: Exclude<DownloadStatus, "completed">,
    knownAttempt?: number,
    extraSet: Partial<typeof schema.downloadQueue.$inferInsert> = {}
  ): DownloadTask | null {
    const db = getDb();
    const rev = this.revisionExpr(id);
    const progress =
      status !== "downloading" ? this.snapshotProgress(id) : undefined;
    let updatedRow: DownloadRow | undefined;
    if (status === "downloading") {
      const currentAttempt = knownAttempt ?? this.get(id)?.attempt ?? 0;
      updatedRow = db
        .update(schema.downloadQueue)
        .set({
          status,
          startedAt: new Date().toISOString(),
          attempt: this.activeRuns.has(id)
            ? currentAttempt
            : currentAttempt + 1,
          ...extraSet,
          revision: rev,
        })
        .where(eq(schema.downloadQueue.id, id))
        .returning()
        .get();
    } else if (status === "failed") {
      updatedRow = db
        .update(schema.downloadQueue)
        .set({
          status,
          finishedAt: new Date().toISOString(),
          speed: 0,
          currentFile: null,
          phase: null,
          ...progress,
          ...extraSet,
          revision: rev,
        })
        .where(eq(schema.downloadQueue.id, id))
        .returning()
        .get();
    } else {
      updatedRow = db
        .update(schema.downloadQueue)
        .set({
          status,
          speed: status === "paused" ? 0 : null,
          currentFile: null,
          phase: null,
          ...progress,
          ...extraSet,
          revision: rev,
        })
        .where(eq(schema.downloadQueue.id, id))
        .returning()
        .get();
    }
    const task = updatedRow ? rowToTask(updatedRow) : null;
    // The worker publishes failures after releasing its active-run state.
    if (status !== "failed") this.syncLive(id, status === "downloading", task);
    return task;
  }

  /** Reload a task from the DB, update the in-memory cache only for active runs, and broadcast it. */
  private syncLive(
    id: number,
    keepLive = false,
    preloadedTask?: DownloadTask | null
  ): void {
    const t = preloadedTask !== undefined ? preloadedTask : this.readRow(id);
    if (t) {
      if (keepLive) {
        const previous = this.live.get(id);
        if (previous) {
          Object.assign(t, pickLiveFields(previous), {
            revision: Math.max(t.revision, previous.revision + 1),
          });
          this.persistProgress(id, t);
        }
        t.state = downloadState(t);
        this.live.set(id, t);
        this.lastWrite.set(id, Date.now());
        this.broadcastProgress(id, t, Date.now());
      } else {
        this.forgetTask(id);
        this.broadcast(t);
      }
    } else {
      this.forgetTask(id);
    }
  }

  /**
   * Merge volatile progress fields into the in-memory snapshot, then fan out to
   * subscribers and persist to SQLite — each on its own throttle so high-frequency
   * byte-level updates stay smooth without overloading the database. Phase
   * changes broadcast at once; `persist` writes the snapshot immediately.
   */
  private updateProgress(
    id: number,
    patch: LiveFields,
    opts?: { persist?: boolean }
  ): void {
    if (runHalted(this.activeRuns.get(id))) return;
    let snap = this.live.get(id);
    if (!snap) {
      const base = this.readRow(id);
      if (!base || base.status !== "downloading") return;
      snap = { ...base };
    }
    const merged = { ...snap, ...patch, revision: snap.revision + 1 };
    merged.state = downloadState(merged);
    this.live.set(id, merged);

    const now = Date.now();
    // Phase or Download Phase changes go out at once (a page count becoming
    // known turns resolving into downloading without an engine phase change);
    // progress-only updates at most once per interval, the latest held back
    // until it ends.
    if (merged.phase !== snap.phase || merged.state.type !== snap.state.type) {
      this.broadcastProgress(id, merged, now);
    } else {
      const wait =
        (this.lastBroadcast.get(id) ?? 0) + PROGRESS_BROADCAST_MS - now;
      if (wait <= 0) this.broadcastProgress(id, merged, now);
      else this.holdProgress(id, wait);
    }
    const lastW = this.lastWrite.get(id) ?? 0;
    if (opts?.persist || now - lastW >= 500) {
      this.persistProgress(id, merged);
      this.lastWrite.set(id, now);
    }
  }

  private broadcastProgress(id: number, task: DownloadTask, now: number): void {
    const held = this.heldProgress.get(id);
    if (held) {
      clearTimeout(held);
      this.heldProgress.delete(id);
    }
    this.broadcast(task);
    this.lastBroadcast.set(id, now);
  }

  /** Send the freshest snapshot once the throttle interval ends. */
  private holdProgress(id: number, wait: number): void {
    if (this.heldProgress.has(id)) return;
    const timer = setTimeout(() => {
      this.heldProgress.delete(id);
      const snap = this.live.get(id);
      if (!snap || runHalted(this.activeRuns.get(id))) return;
      const now = Date.now();
      const remaining =
        (this.lastBroadcast.get(id) ?? 0) + PROGRESS_BROADCAST_MS - now;
      if (remaining > 0) this.holdProgress(id, remaining);
      else this.broadcastProgress(id, snap, now);
    }, wait);
    timer.unref?.();
    this.heldProgress.set(id, timer);
  }

  /** Drop a task's live snapshot and its broadcast and persist throttle state. */
  private forgetTask(id: number): void {
    this.live.delete(id);
    this.forgetBroadcast(id);
    this.lastWrite.delete(id);
  }

  /** Drop a task's throttle state, including any held progress. */
  private forgetBroadcast(id: number): void {
    this.lastBroadcast.delete(id);
    const held = this.heldProgress.get(id);
    if (held) {
      clearTimeout(held);
      this.heldProgress.delete(id);
    }
  }

  private persistProgress(id: number, p: DownloadTask): void {
    getDb()
      .update(schema.downloadQueue)
      .set({
        progressCurrent: p.progressCurrent,
        progressTotal: p.progressTotal,
        speed: p.speed,
        currentFile: p.currentFile,
        bytesCurrent: p.bytesCurrent,
        bytesTotal: p.bytesTotal,
        revision: p.revision,
        phase: p.phase,
      })
      .where(eq(schema.downloadQueue.id, id))
      .run();
  }

  /** Pause an in-flight download (aborts active transfer, preserves saved pages, frees concurrency slot) or a queued one. */
  pause(id: number): boolean {
    const task = this.get(id);
    if (!task) return false;
    const run = this.activeRuns.get(id);
    if (run?.committing) return false;
    if (task.status === "queued" || task.status === "downloading") {
      if (run) {
        run.paused = true;
        run.stopped = true;
        run.pauseSignal.paused = true;
        run.controller.abort(new DownloadPausedError());
        wakePaused(run);
      }
      this.setStatus(id, "paused");
      return true;
    }
    return false;
  }

  /** Resume a paused task (re-queues it for the next available slot), or retry a settled failed task. */
  async resume(id: number): Promise<boolean> {
    const task = this.get(id);
    if (!task) return false;
    if (task.status === "paused") {
      this.setStatus(id, "queued");
      void this.pump();
      return true;
    }
    if (task.status === "failed") return this.retry(id);
    return false;
  }

  /**
   * Pause all queued and non-committing active downloads atomically (queued
   * first so no slot refills mid-sweep). Returns the ids it paused.
   */
  pauseAll(): number[] {
    const db = getDb();
    const queuedRows = db
      .select({ id: schema.downloadQueue.id })
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.status, "queued"))
      .all();
    const pausedIds: number[] = [];
    if (queuedRows.length > 0) {
      const ids = queuedRows.map((row) => row.id);
      // RETURNING yields exactly the rows this sweep paused — no per-row re-read.
      const paused = runIdChunks(ids, (chunk) =>
        db
          .update(schema.downloadQueue)
          .set({
            status: "paused",
            speed: 0,
            currentFile: null,
            phase: null,
            revision: sql`${schema.downloadQueue.revision} + 1`,
          })
          .where(
            and(
              inArray(schema.downloadQueue.id, chunk),
              eq(schema.downloadQueue.status, "queued")
            )
          )
          .returning()
          .all()
      );
      for (const id of ids) {
        this.forgetTask(id);
      }
      for (const row of paused) {
        this.broadcast(rowToTask(row));
        pausedIds.push(row.id);
      }
    }
    const downloadingRows = db
      .select({ id: schema.downloadQueue.id })
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.status, "downloading"))
      .all();
    for (const { id } of downloadingRows) {
      if (this.pause(id)) pausedIds.push(id);
    }
    return pausedIds;
  }

  /** Resume every paused download and pump once. Returns the ids it resumed. */
  resumeAll(): number[] {
    const db = getDb();
    const pausedRows = db
      .select({ id: schema.downloadQueue.id })
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.status, "paused"))
      .all();
    if (!pausedRows.length) return [];
    const ids = pausedRows.map((row) => row.id);
    const queued = runIdChunks(ids, (chunk) =>
      db
        .update(schema.downloadQueue)
        .set({
          status: "queued",
          speed: null,
          currentFile: null,
          phase: null,
          revision: sql`${schema.downloadQueue.revision} + 1`,
        })
        .where(
          and(
            inArray(schema.downloadQueue.id, chunk),
            eq(schema.downloadQueue.status, "paused")
          )
        )
        .returning()
        .all()
    );
    for (const id of ids) this.live.delete(id);
    for (const row of queued) this.broadcast(rowToTask(row));
    if (queued.length > 0) void this.pump();
    return queued.map((row) => row.id);
  }

  /**
   * Retry all permanently failed (non-cancelled, non-retry-wait) downloads and
   * pump once. Downloads still stopping, with a busy archive or changed while
   * their paths resolved are skipped. Returns the ids it re-queued.
   */
  async retryFailed(): Promise<number[]> {
    const db = getDb();
    const failures = db
      .select({
        id: schema.downloadQueue.id,
        outputPath: schema.downloadQueue.outputPath,
        mergeJobId: schema.downloadQueue.mergeJobId,
        revision: schema.downloadQueue.revision,
      })
      .from(schema.downloadQueue)
      .where(
        and(
          eq(schema.downloadQueue.status, "failed"),
          isNull(schema.downloadQueue.retryAt),
          or(
            isNull(schema.downloadQueue.errorCode),
            ne(schema.downloadQueue.errorCode, "cancelled")
          )
        )
      );
    const rows = failures.all().filter((row) => !this.activeRuns.has(row.id));
    if (!rows.length) return [];
    const resources = await mapLimit(rows, 16, async ({ outputPath }) =>
      outputPath ? archiveResourceAsync(outputPath) : null
    );
    // Validate the entire batch after path resolution, so a lock acquired or
    // a task changed while another path was resolving is visible here.
    const current = new Map(failures.all().map((row) => [row.id, row]));
    const ids = rows
      .filter((row, index) => {
        const fresh = current.get(row.id);
        const resource = resources[index];
        return (
          fresh &&
          fresh.revision === row.revision &&
          fresh.outputPath === row.outputPath &&
          fresh.mergeJobId === row.mergeJobId &&
          !this.activeRuns.has(row.id) &&
          !(resource && archiveMutations.isBusy(resource))
        );
      })
      .map((row) => row.id);
    if (!ids.length) return [];
    for (const id of ids) {
      const pending = this.retryTimers.get(id);
      if (pending) {
        clearTimeout(pending);
        this.retryTimers.delete(id);
      }
      this.live.delete(id);
    }
    const requeued = runIdChunks(ids, (chunk) =>
      db
        .update(schema.downloadQueue)
        .set({
          status: "queued",
          speed: null,
          currentFile: null,
          phase: null,
          errorMessage: null,
          errorCode: null,
          retryAt: null,
          retryCount: 0,
          startedAt: null,
          finishedAt: null,
          revision: sql`${schema.downloadQueue.revision} + 1`,
        })
        .where(inArray(schema.downloadQueue.id, chunk))
        .returning()
        .all()
    );
    for (const row of requeued) this.broadcast(rowToTask(row));
    void this.pump();
    return requeued.map((row) => row.id);
  }

  /** Move a queued task ahead of every other queued download. */
  prioritize(id: number): boolean {
    const task = this.get(id);
    if (!task || task.status !== "queued") return false;
    const db = getDb();
    const top = db
      .select({ priority: schema.downloadQueue.priority })
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.status, "queued"))
      .orderBy(desc(schema.downloadQueue.priority))
      .limit(1)
      .get();
    const nextPriority = Math.max(
      (top?.priority ?? 0) + 1,
      (task.priority ?? 0) + 1
    );
    const updated = db
      .update(schema.downloadQueue)
      .set({ priority: nextPriority, revision: this.revisionExpr(id) })
      .where(
        and(
          eq(schema.downloadQueue.id, id),
          eq(schema.downloadQueue.status, "queued")
        )
      )
      .returning()
      .get();
    if (updated) this.broadcast(rowToTask(updated));
    return true;
  }

  /** A failed task may still be waiting for its automatic retry timer. */
  hasPendingRetry(id: number): boolean {
    return this.get(id)?.state.type === "retry-wait";
  }

  /** Cancel: stop an in-flight job and mark it failed/cancelled. */
  cancel(id: number): boolean {
    const task = this.get(id);
    if (!task) return false;
    const retryTimer = this.retryTimers.get(id);
    // A durable retry deadline counts even before start() re-arms its timer
    // (startup recovery cancels interrupted merge downloads that early).
    if (
      task.status === "failed" &&
      (retryTimer || task.state.type === "retry-wait")
    ) {
      if (retryTimer) clearTimeout(retryTimer);
      this.retryTimers.delete(id);
      const updated = getDb()
        .update(schema.downloadQueue)
        .set({
          errorMessage: "Cancelled by user",
          errorCode: "cancelled",
          retryAt: null,
          speed: 0,
          currentFile: null,
          phase: null,
          revision: this.revisionExpr(id),
        })
        .where(eq(schema.downloadQueue.id, id))
        .returning()
        .get();
      const updatedTask = updated ? rowToTask(updated) : null;
      this.syncLive(id, false, updatedTask);
      this.discoverCompletedDownload(id, undefined, updatedTask);
      return true;
    }
    if (this.activeRuns.get(id)?.committing) return false;
    if (
      task.status === "queued" ||
      task.status === "downloading" ||
      task.status === "paused"
    ) {
      const run = this.activeRuns.get(id);
      if (run) {
        run.cancelled = true;
        run.paused = false;
        run.stopped = true;
        run.controller.abort(new Error("Cancelled by user"));
        // A worker parked on the pause gate must exit promptly.
        wakePaused(run);
      }
      const progress = this.snapshotProgress(id);
      const updated = getDb()
        .update(schema.downloadQueue)
        .set({
          status: "failed",
          finishedAt: new Date().toISOString(),
          errorMessage: "Cancelled by user",
          errorCode: "cancelled",
          retryAt: null,
          speed: 0,
          currentFile: null,
          phase: null,
          ...progress,
          revision: this.revisionExpr(id),
        })
        .where(eq(schema.downloadQueue.id, id))
        .returning()
        .get();
      const updatedTask = updated ? rowToTask(updated) : null;
      if (run) {
        this.forgetTask(id);
      } else {
        this.syncLive(id, false, updatedTask);
        this.discoverCompletedDownload(id, undefined, updatedTask);
      }
      return true;
    }
    return false;
  }

  /**
   * Re-queue a task that failed on a transient error (CDN 503/timeout) after a
   * progressive cooldown, up to MAX_AUTO_RETRIES times. The row stays visible as
   * "failed" with an explicit retry deadline until the timer flips it back to
   * "queued"; a manual retry or delete supersedes the pending timer via status guards.
   */
  private scheduleAutoRetry(
    id: number,
    message: string,
    retryAfterMs: number | null = null,
    extraSet: Partial<typeof schema.downloadQueue.$inferInsert> = {}
  ): DownloadTask | null {
    const nextRetryCount = (this.get(id)?.retryCount ?? 0) + 1;
    if (nextRetryCount > MAX_AUTO_RETRIES) {
      return this.setStatus(id, "failed", undefined, {
        errorMessage: message,
        retryAt: null,
        ...extraSet,
      });
    }
    const baseDelay =
      AUTO_RETRY_DELAYS_MS[nextRetryCount - 1] ??
      AUTO_RETRY_DELAYS_MS[AUTO_RETRY_DELAYS_MS.length - 1];
    const delayMs =
      retryAfterMs !== null
        ? Math.min(Math.max(baseDelay, retryAfterMs), MAX_AUTO_RETRY_DELAY_MS)
        : baseDelay;
    const progress = this.snapshotProgress(id);
    const updated = getDb()
      .update(schema.downloadQueue)
      .set({
        status: "failed",
        finishedAt: new Date().toISOString(),
        errorMessage: message,
        retryAt: new Date(Date.now() + delayMs).toISOString(),
        retryCount: nextRetryCount,
        speed: 0,
        currentFile: null,
        phase: null,
        ...progress,
        ...extraSet,
        revision: this.revisionExpr(id),
      })
      .where(eq(schema.downloadQueue.id, id))
      .returning()
      .get();
    const updatedTask = updated ? rowToTask(updated) : null;
    this.armRetry(id, delayMs);
    return updatedTask;
  }

  private armRetry(id: number, delay: number): void {
    const existing = this.retryTimers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.retryTimers.delete(id);
      if (this.shuttingDown) return;
      const t = this.readRow(id);
      if (!t || t.state.type !== "retry-wait") return; // user retried or deleted meanwhile
      const updated = getDb()
        .update(schema.downloadQueue)
        .set({
          status: "queued",
          speed: null,
          currentFile: null,
          phase: null,
          errorMessage: null,
          errorCode: null,
          retryAt: null,
          startedAt: null,
          finishedAt: null,
          revision: this.revisionExpr(id),
        })
        .where(eq(schema.downloadQueue.id, id))
        .returning()
        .get();
      this.syncLive(id, false, updated ? rowToTask(updated) : null);
      void this.pump();
    }, delay);
    timer.unref();
    this.retryTimers.set(id, timer);
  }

  /** Re-queue a settled failed/completed task, resuming from partial page files. */
  async retry(id: number, signal?: AbortSignal): Promise<boolean> {
    const task = this.readRow(id);
    if (!task) return false;
    if (task.status !== "failed" && task.status !== "completed") return false;
    // A cancelled run can remain in-flight until its current request unwinds.
    // Starting another writer against the same scratch directory would race it.
    if (this.activeRuns.has(id) || signal?.aborted) return false;
    if (task.outputPath) {
      const resource = await archiveResourceAsync(task.outputPath);
      // Another action, a retry timer, or a merge can change this row during I/O.
      const current = this.readRow(id);
      if (
        !current ||
        current.status !== task.status ||
        current.revision !== task.revision ||
        current.outputPath !== task.outputPath ||
        current.mergeJobId !== task.mergeJobId ||
        this.activeRuns.has(id) ||
        signal?.aborted ||
        archiveMutations.isBusy(resource)
      )
        return false;
    }
    const pending = this.retryTimers.get(id);
    if (pending) {
      clearTimeout(pending);
      this.retryTimers.delete(id);
    }
    const rev = this.revisionExpr(id);
    this.live.delete(id);
    const updated = getDb()
      .update(schema.downloadQueue)
      .set({
        status: "queued",
        speed: null,
        currentFile: null,
        phase: null,
        errorMessage: null,
        errorCode: null,
        retryAt: null,
        retryCount: 0,
        startedAt: null,
        finishedAt: null,
        revision: rev,
      })
      .where(eq(schema.downloadQueue.id, id))
      .returning()
      .get();
    if (updated) this.broadcast(rowToTask(updated));
    void this.pump();
    return true;
  }

  /** Delete a task and its scratch directory. Active callers must cancel first. */
  remove(id: number): boolean {
    const task = this.get(id);
    if (
      !task ||
      this.isRunning(id) ||
      ["queued", "downloading", "paused"].includes(task.status)
    )
      return false;
    getDb()
      .delete(schema.downloadQueue)
      .where(eq(schema.downloadQueue.id, id))
      .run();
    this.forgetTask(id);
    const pending = this.retryTimers.get(id);
    if (pending) {
      clearTimeout(pending);
      this.retryTimers.delete(id);
    }
    void fs.promises
      .rm(path.join(getTmpDir(), "downloads", String(id)), {
        recursive: true,
        force: true,
      })
      .catch((err: unknown) =>
        console.warn("[h-tosho] failed to remove download scratch dir:", err)
      );
    this.broadcastRemovals([id]);
    return true;
  }

  /** Delete all completed tasks. */
  clearCompleted(): number {
    const db = getDb();
    const removed = db
      .delete(schema.downloadQueue)
      .where(eq(schema.downloadQueue.status, "completed"))
      .returning({ id: schema.downloadQueue.id })
      .all();
    for (const { id } of removed) {
      this.forgetTask(id);
    }
    this.broadcastRemovals(removed.map((row) => row.id));
    return removed.length;
  }

  /** Delete all settled cancelled tasks and clean their leftover partial scratch dirs. */
  clearCancelled(): number {
    const db = getDb();
    const candidates = db
      .select({ id: schema.downloadQueue.id })
      .from(schema.downloadQueue)
      .where(
        and(
          eq(schema.downloadQueue.status, "failed"),
          eq(schema.downloadQueue.errorCode, "cancelled")
        )
      )
      .all()
      .filter((row) => !this.activeRuns.has(row.id));
    if (!candidates.length) return 0;
    const ids = candidates.map((row) => row.id);
    const removed = runIdChunks(ids, (chunk) =>
      db
        .delete(schema.downloadQueue)
        .where(inArray(schema.downloadQueue.id, chunk))
        .returning({ id: schema.downloadQueue.id })
        .all()
    );
    for (const { id } of removed) {
      this.forgetTask(id);
      const pending = this.retryTimers.get(id);
      if (pending) {
        clearTimeout(pending);
        this.retryTimers.delete(id);
      }
      void fs.promises
        .rm(path.join(getTmpDir(), "downloads", String(id)), {
          recursive: true,
          force: true,
        })
        .catch((err: unknown) =>
          console.warn("[h-tosho] failed to remove download scratch dir:", err)
        );
    }
    this.broadcastRemovals(removed.map((row) => row.id));
    return removed.length;
  }
  /** Most recent completed task for a gallery (duplicate-download guard). */
  findCompleted(source: DoujinSource, galleryId: string): DownloadTask | null {
    const row = getDb()
      .select()
      .from(schema.downloadQueue)
      .where(
        and(
          eq(schema.downloadQueue.source, source),
          eq(schema.downloadQueue.galleryId, galleryId),
          eq(schema.downloadQueue.status, "completed")
        )
      )
      .orderBy(desc(schema.downloadQueue.id))
      .limit(1)
      .get();
    return row ? this.overlayLive(rowToTask(row)) : null;
  }

  /**
   * Most recent queued/downloading/paused task for a gallery — blocks duplicate
   * enqueues of work that is already in flight or waiting.
   */
  findActive(source: DoujinSource, galleryId: string): DownloadTask | null {
    const row = getDb()
      .select()
      .from(schema.downloadQueue)
      .where(
        and(
          eq(schema.downloadQueue.source, source),
          eq(schema.downloadQueue.galleryId, galleryId),
          or(
            inArray(schema.downloadQueue.status, [
              "queued",
              "downloading",
              "paused",
            ]),
            and(
              eq(schema.downloadQueue.status, "failed"),
              isNotNull(schema.downloadQueue.retryAt)
            )
          )
        )
      )
      .orderBy(desc(schema.downloadQueue.id))
      .limit(1)
      .get();
    return row ? this.overlayLive(rowToTask(row)) : null;
  }

  /** Every completed gallery (newest first) — powers the "already downloaded" badges. */
  completedGalleries(): {
    source: string;
    galleryId: string;
    title: string | null;
    finishedAt: string | null;
  }[] {
    return getDb()
      .select({
        source: schema.downloadQueue.source,
        galleryId: schema.downloadQueue.galleryId,
        title: schema.downloadQueue.title,
        finishedAt: schema.downloadQueue.finishedAt,
      })
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.status, "completed"))
      .orderBy(desc(schema.downloadQueue.id))
      .all();
  }

  // ---------------- Pump / concurrency ----------------

  private claimNext(): DownloadRow | null {
    if (this.shuttingDown || this.held()) return null;
    const db = getDb();
    const activeIds = [...this.activeRuns.keys()];
    const row = db
      .select()
      .from(schema.downloadQueue)
      .where(
        activeIds.length > 0
          ? and(
              eq(schema.downloadQueue.status, "queued"),
              notInArray(schema.downloadQueue.id, activeIds)
            )
          : eq(schema.downloadQueue.status, "queued")
      )
      .orderBy(
        desc(schema.downloadQueue.priority),
        asc(schema.downloadQueue.id)
      )
      .limit(1)
      .get();
    if (!row) return null;
    this.setStatus(row.id, "downloading", row.attempt);
    return row;
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.shuttingDown) return;
    this.pumping = true;
    try {
      const maxConcurrent = Math.max(
        1,
        this.settingsProvider().maxConcurrentDownloads || 1
      );
      while (!this.shuttingDown && this.running < maxConcurrent) {
        const next = this.claimNext();
        if (!next) break;
        this.running++;
        const runPromise = this.process(next)
          .catch((error: unknown) => {
            console.warn(
              `[h-tosho] unexpected error in download worker #${next.id}:`,
              error
            );
          })
          .finally(() => {
            this.runPromises.delete(runPromise);
            this.running--;
            void this.pump();
          });
        this.runPromises.add(runPromise);
      }
    } finally {
      this.pumping = false;
    }
  }

  // ---------------- Execution ----------------

  /** Discover a merged series only once every sibling has settled. */
  private discoverCompletedDownload(
    id: number,
    seriesName?: string,
    knownTask?: DownloadTask | null
  ): void {
    const task = knownTask !== undefined ? knownTask : this.readRow(id);
    if (!task || task.mergeJobId != null) return;
    let outputPath = task.status === "completed" ? task.outputPath : null;
    if (task.mergeFolder) {
      const siblings = getDb()
        .select()
        .from(schema.downloadQueue)
        .where(eq(schema.downloadQueue.mergeFolder, task.mergeFolder))
        .all();
      if (
        siblings.some(
          (sibling) =>
            ["queued", "downloading", "paused"].includes(sibling.status) ||
            sibling.retryAt ||
            this.activeRuns.has(sibling.id)
        )
      )
        return;
      outputPath ??=
        siblings.find(
          (sibling) => sibling.status === "completed" && sibling.outputPath
        )?.outputPath ?? null;
    }
    if (!outputPath) return;
    try {
      queueDownloadedMatchDiscovery(
        task.mergeFolder ? path.dirname(outputPath) : outputPath,
        task.mergeFolder ?? seriesName ?? task.title ?? undefined
      );
    } catch (error) {
      console.warn(
        "[h-tosho] Could not queue download match discovery:",
        error instanceof Error ? error.message : error
      );
    }
  }

  private async process(row: DownloadRow): Promise<void> {
    const ctx: RunContext = {
      cancelled: false,
      paused: false,
      shuttingDown: false,
      controller: new AbortController(),
      stopped: false,
      committing: false,
      pauseSignal: { paused: false, waiters: [] },
    };
    this.activeRuns.set(row.id, ctx);
    // Per-task scratch space: pages stream to disk here so only the in-flight
    // images (bounded by maxImageConcurrency) live in RAM.
    const tmpDir = path.join(getTmpDir(), "downloads", String(row.id));
    let discoverySeriesName: string | undefined;
    let finalTask: DownloadTask | null | undefined;
    const checkRunStop = (): void => {
      if (ctx.cancelled) throw new Error("Cancelled by user");
      if (ctx.paused) throw new DownloadPausedError();
      if (ctx.shuttingDown) throw new DownloadShutdownError();
    };
    const perform = async (previous: string | null) => {
      checkRunStop();
      const settings = this.settingsProvider();
      if (!settings.downloadDirectory) {
        throw new Error(
          "No download directory configured. Set an output folder in Settings → Downloads first."
        );
      }
      const provider = getDoujinProvider(row.source);
      if (!provider) throw new Error(`Unknown source: ${row.source}`);

      // Resolve the full gallery (metadata + image list).
      this.updateProgress(
        row.id,
        {
          phase: "resolving",
          progressCurrent: 0,
          progressTotal: 0,
          speed: 0,
          currentFile: "Resolving gallery…",
          bytesCurrent: 0,
          bytesTotal: 0,
        },
        { persist: true }
      );
      // The frozen canonical URL (sourceUrl) wins over re-derivation from
      // the current account/site settings: a site cutover must not rewrite
      // queued work.
      const idOrUrl = row.sourceUrl ?? row.galleryId;
      const gallery = await retryTransient(
        () =>
          resolveDuplicateGallery(parseDoujinSource(row.source), idOrUrl, true),
        4,
        [2000, 10000, 30000],
        ctx.controller.signal
      );
      discoverySeriesName = gallery.series ?? gallery.title;
      checkRunStop();
      recordGalleryIdentity(gallery);
      const total = gallery.pages.length;
      if (!total) throw new Error("Gallery has no downloadable pages.");
      this.updateProgress(
        row.id,
        {
          phase: "downloading",
          progressCurrent: 0,
          progressTotal: total,
          speed: 0,
          currentFile: null,
          bytesCurrent: 0,
          bytesTotal: 0,
        },
        { persist: true }
      );

      const base = path.resolve(settings.downloadDirectory);
      const destination = await this.outputDestination(row, gallery, base);
      const publish = async () => {
        checkRunStop();
        // Download all pages with bounded concurrency + rate limiting (streamed for live progress).
        const images = await downloadPages(
          gallery,
          row.id,
          settings,
          ctx,
          tmpDir,
          (id, patch, options) => this.updateProgress(id, patch, options)
        );
        checkRunStop();

        // Write to disk (cbz or folder) and record the output path.
        this.updateProgress(
          row.id,
          { phase: "packing", currentFile: "Packing archive…" },
          { persist: true }
        );
        const outputPath = await this.writeOutput(
          row,
          gallery,
          images,
          base,
          destination,
          ctx
        );

        // The output is final: the scratch pages are no longer needed. On failure
        // or pause the tmpDir is deliberately kept so a retry/resume continues from partial data.
        // Cleanup completes before the 'completed' status is published so nothing
        // observes a completed task whose scratch dir is still on disk.
        await fs.promises.rm(tmpDir, { recursive: true, force: true });

        const finalBytes = this.live.get(row.id)?.bytesCurrent ?? 0;
        const completedRow = getDb()
          .update(schema.downloadQueue)
          .set({
            outputPath,
            status: "completed",
            finishedAt: new Date().toISOString(),
            progressCurrent: total,
            progressTotal: total,
            bytesCurrent: finalBytes,
            bytesTotal: finalBytes,
            speed: 0,
            currentFile: null,
            phase: null,
            errorMessage: null,
            errorCode: null,
            retryAt: null,
            revision: this.revisionExpr(row.id),
          })
          .where(eq(schema.downloadQueue.id, row.id))
          .returning()
          .get();
        finalTask = completedRow ? rowToTask(completedRow) : null;
        // A downloaded gallery is no longer a Better Edition find to review.
        invalidateBetterEditionFinds();
        // Only completed downloads are taste signals. Failed or cancelled work
        // must not permanently bias the recommendation profile.
        recordGalleryTags(parseDoujinSource(row.source), gallery);
        // Fetched after completion and never awaited: a thumbnail must not
        // delay or fail its download.
        if (completedRow) void saveDownloadThumbnail(row.id, gallery.coverUrl);
      };
      // Legacy merges take the library and archive locks in the publication guard.
      if (row.mergeFolder || (previous && row.outputPath === destination)) {
        await publish();
      } else {
        const next = await archiveResourceAsync(destination);
        // An overlapping reservation already covers this destination.
        if (
          previous &&
          (pathContains(previous, next) || pathContains(next, previous))
        )
          await publish();
        else await archiveMutations.run([next], publish, ctx.controller.signal);
      }
    };
    try {
      while (row.outputPath && !row.mergeFolder) {
        const previous = await archiveResourceAsync(row.outputPath);
        const ran = await archiveMutations.run(
          [previous],
          async () => {
            // A Protected Merge may move the previous output while we wait
            // for its identity or reservation. Reacquire for the moved path.
            const current = this.readRow(row.id);
            const outputPath = current?.outputPath ?? null;
            if (outputPath !== row.outputPath) {
              row.outputPath = outputPath;
              row.mergeJobId = current?.mergeJobId ?? null;
              return false;
            }
            await perform(previous);
            return true;
          },
          ctx.controller.signal
        );
        if (ran) return;
      }
      await perform(null);
    } catch (e) {
      ctx.stopped = true;
      wakePaused(ctx);
      if (ctx.paused || e instanceof DownloadPausedError) {
        // Pause already set DB status to 'paused' (or a rapid resume flipped it to 'queued').
        // Persist any final progress counts while preserving partial files for resume.
        const progress = this.snapshotProgress(row.id);
        if (progress) {
          const pausedRow = getDb()
            .update(schema.downloadQueue)
            .set({
              ...progress,
              speed: 0,
              currentFile: null,
              phase: null,
              revision: this.revisionExpr(row.id),
            })
            .where(eq(schema.downloadQueue.id, row.id))
            .returning()
            .get();
          finalTask = pausedRow ? rowToTask(pausedRow) : null;
        }
      } else if (ctx.shuttingDown || e instanceof DownloadShutdownError) {
        // Server shutdown: return to 'queued' so the next startup resumes from saved pages.
        const progress = this.snapshotProgress(row.id);
        const shutdownRow = getDb()
          .update(schema.downloadQueue)
          .set({
            status: "queued",
            speed: null,
            currentFile: null,
            phase: null,
            startedAt: null,
            ...progress,
            revision: this.revisionExpr(row.id),
          })
          .where(eq(schema.downloadQueue.id, row.id))
          .returning()
          .get();
        finalTask = shutdownRow ? rowToTask(shutdownRow) : null;
      } else if (!ctx.cancelled) {
        const message = e instanceof Error ? e.message : String(e);
        const errorCode = classifyDownloadError(e, false);
        const progress = this.snapshotProgress(row.id);
        if (isTransientError(e)) {
          finalTask = this.scheduleAutoRetry(
            row.id,
            message,
            errorRetryAfterMs(e),
            {
              errorCode,
              ...progress,
            }
          );
        } else {
          finalTask = this.setStatus(row.id, "failed", undefined, {
            errorMessage: message,
            errorCode,
            retryAt: null,
            ...progress,
          });
        }
      }
    } finally {
      // NOTE: the tmpDir intentionally survives a failed/paused run (resume-from-partial);
      // it is removed here only implicitly by success above or by an explicit remove().
      // Drop the in-memory snapshot so subsequent reads reflect the authoritative DB state.
      this.forgetTask(row.id);
      // Defensive: no worker may stay parked on the pause gate after the run ends.
      wakePaused(ctx);
      this.activeRuns.delete(row.id);
      if (!ctx.paused && !ctx.shuttingDown)
        this.discoverCompletedDownload(row.id, discoverySeriesName, finalTask);
      const final = finalTask !== undefined ? finalTask : this.readRow(row.id);
      if (final) this.broadcast(final);
    }
  }

  /**
   * Write the finished gallery under the configured download location. By default
   * each gallery gets its own subfolder; merged downloads (mergeFolder set) share
   * one folder so Kavita groups them into a single series:
   *   <downloadLocation>/<Doujin Name>/Doujin Name.cbz      (cbz)
   *   <downloadLocation>/<Merged Series>/ch01 <Chapter>.cbz  (merged cbz)
   *   <downloadLocation>/<Doujin Name>/001.jpg, …           (folder)
   */
  private async outputDestination(
    row: DownloadRow,
    gallery: DoujinGallery,
    base: string
  ): Promise<string> {
    if (row.mergeFolder && row.outputFormat === "folder")
      throw new Error("Merged downloads require CBZ output");
    const dir = row.mergeFolder
      ? await mergeFolderPath(base, row.mergeFolder)
      : await galleryFolderPath(
          base,
          gallery.title,
          row.source,
          gallery.galleryId
        );
    if (row.outputFormat === "folder") return dir;
    return galleryArchivePath(
      dir,
      gallery.title,
      row.source,
      gallery.galleryId,
      row.chapterNumber
    );
  }

  private async writeOutput(
    row: DownloadRow,
    gallery: DoujinGallery,
    images: { name: string; path: string }[],
    base: string,
    destination: string,
    ctx: RunContext
  ): Promise<string> {
    const dir =
      row.outputFormat === "folder" ? destination : path.dirname(destination);
    if (ctx.cancelled) throw new Error("Cancelled by user");
    if (ctx.paused) throw new DownloadPausedError();
    if (ctx.shuttingDown) throw new DownloadShutdownError();
    await fs.promises.mkdir(base, { recursive: true });
    // Stage on the destination volume; cancellation never touches published files.
    const stagingDir = await fs.promises.mkdtemp(
      path.join(base, ".htosho-download-")
    );
    const comicInfo = generateComicInfoXml(gallery, this.mergeOptions(row));
    // Every publication, CBZ or folder, goes through the installed guard.
    const publish = <T>(commit: () => Promise<T>): Promise<T> =>
      guardDownloadPublication(
        {
          downloadId: row.id,
          targetDir: dir,
          previousOutputPath: row.outputPath,
          mergeJobId: row.mergeJobId,
          legacyMergeFolder: row.mergeFolder,
        },
        async () => {
          if (ctx.cancelled) throw new Error("Cancelled by user");
          if (ctx.paused) throw new DownloadPausedError();
          if (ctx.shuttingDown) throw new DownloadShutdownError();
          ctx.committing = true;
          return commit();
        },
        ctx.controller.signal
      );
    try {
      if (row.outputFormat === "folder") {
        // The published folder needs ordinary directory permissions even
        // though mkdtemp restricts access to the staging directory itself.
        const stagedFolder = path.join(stagingDir, "folder");
        await fs.promises.mkdir(stagedFolder);
        await mapLimit(images, 4, (img) => {
          if (ctx.cancelled) throw new Error("Cancelled by user");
          if (ctx.paused) throw new DownloadPausedError();
          if (ctx.shuttingDown) throw new DownloadShutdownError();
          return stageFolderPage(img.path, path.join(stagedFolder, img.name));
        });
        await fs.promises.writeFile(
          path.join(stagedFolder, "ComicInfo.xml"),
          comicInfo
        );
        if (ctx.cancelled) throw new Error("Cancelled by user");
        if (ctx.paused) throw new DownloadPausedError();
        if (ctx.shuttingDown) throw new DownloadShutdownError();
        return await publish(async () => {
          try {
            await fs.promises.lstat(dir);
          } catch (error) {
            if (errnoCode(error) !== "ENOENT") throw error;
            await fs.promises.rename(stagedFolder, dir);
            return dir;
          }
          // Preserve unrelated files in an existing gallery folder. Each name is
          // distinct, so replacements are independent; a little parallelism
          // keeps large galleries from paying hundreds of serial rename trips.
          await mapLimit(
            [...images.map((img) => img.name), "ComicInfo.xml"],
            4,
            (name) =>
              replacePublishedFile(
                path.join(stagedFolder, name),
                path.join(dir, name)
              )
          );
          return dir;
        });
      }

      const file = destination;
      const stagedFile = path.join(stagingDir, "archive.cbz");
      await buildZipFromFiles(
        images,
        stagedFile,
        [{ name: "ComicInfo.xml", data: Buffer.from(comicInfo, "utf8") }],
        ctx.controller.signal
      );
      if (ctx.cancelled) throw new Error("Cancelled by user");
      if (ctx.paused) throw new DownloadPausedError();
      if (ctx.shuttingDown) throw new DownloadShutdownError();
      return await publish(async () => {
        await fs.promises.mkdir(dir, { recursive: true });
        await replacePublishedFile(stagedFile, file);
        await noteDownloadedArchive(file, gallery);
        return file;
      });
    } finally {
      await fs.promises.rm(stagingDir, { recursive: true, force: true });
    }
  }

  /** ComicInfo overrides for merged downloads: shared series name + manual chapter number. */
  private mergeOptions(
    row: DownloadRow
  ): { seriesName?: string; number?: string } | undefined {
    if (!row.mergeFolder && row.chapterNumber == null) return undefined;
    return {
      ...(row.mergeFolder ? { seriesName: row.mergeFolder } : {}),
      ...(row.chapterNumber != null
        ? { number: String(row.chapterNumber) }
        : {}),
    };
  }
}

function pickLiveFields(t: DownloadTask): LiveFields {
  return {
    progressCurrent: t.progressCurrent,
    progressTotal: t.progressTotal,
    speed: t.speed,
    currentFile: t.currentFile,
    bytesCurrent: t.bytesCurrent,
    bytesTotal: t.bytesTotal,
    revision: t.revision,
    phase: t.phase,
  };
}

/** Shared singleton wired to live settings at construction time. */
export const downloadQueue = new DownloadQueue(
  () => getDownloaderSettings(),
  () => !doujinFeaturesOn()
);
