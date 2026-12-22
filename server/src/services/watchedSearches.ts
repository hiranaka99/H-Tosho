import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
  lte,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";
import { getDb, schema, type Db } from "../db/index.js";
import { topicRevision, trackTopic } from "../db/revisions.js";
import { getDoujinProvider } from "../downloader/providers.js";
import type { DoujinSearchResult } from "../downloader/types.js";
import {
  isDoujinSource,
  parseDoujinSource,
  type DoujinSource,
} from "../contracts/doujin.js";
import {
  isNonNegativeInteger,
  isOneOf,
  isPositiveId,
  isRecord,
} from "../contracts/guards.js";
import { doujinProviderDescriptors } from "../contracts/doujinProviders/index.js";
import {
  ACCOUNT_WATCH_SOURCES,
  normalizeWatchQuery,
  sameWatchQuery,
  watchAccountReason,
  watchNeedsAccount,
} from "../contracts/watchRules.js";
import { JobCancelled, type LogFn } from "../jobs/queue.js";
import {
  isAccountConfigured,
  onEhentaiAccountChange,
} from "./ehentaiAccount.js";
import {
  describeRateLimit,
  notify,
  NotificationFailure,
} from "../notify/dispatcher.js";
import {
  getNotificationSettings,
  getWatchedSearchIntervalMinutes,
} from "./settings.js";
import type { NotificationSettings } from "../contracts/notifications.js";
import {
  findBetterEditions,
  type BetterEditionOf,
} from "./galleryDuplicates.js";
import {
  effectiveFollowingInterval,
  storedFollowingInterval,
  storedNotificationMode,
  FOLLOWING_INTERVAL_MINUTES,
  FOLLOWING_SEARCH_LIMIT,
  FOLLOWING_TARGET_LIMIT,
  type CheckWatchedSearchesCommand,
  type FollowingFeedOptions,
  type WatchedGalleryFeed,
  type WatchedNewGallery,
  type WatchedSearch,
  type WatchedSearchSummary,
  type WatchedSearchFolder,
  type WatchedSearchFolderPatch,
  type WatchedSearchPatch,
  type WatchedSearchResultItem,
  NOTIFICATION_MODES,
} from "../contracts/following.js";

/**
 * Watched searches: saved doujin queries (source + search-box syntax) that are
 * re-run periodically. Galleries already reported for a search are tracked in
 * `watched_search_seen`; only genuinely new results trigger a Discord ping.
 * The first check seeds the seen set silently so saving a watch never spams
 * the channel with the search's existing backlog.
 */

/** Unknown or invalid provider counts stay absent rather than displaying zero pages. */
function pageCountMetadata(value: unknown): { pageCount?: number } {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? { pageCount: value }
    : {};
}

/** Per-search cap on remembered gallery ids so the table cannot grow unbounded. */
const SEEN_RETENTION = 2000;
const SEEN_PRUNE_TO = 1500;
/** Cap on the persisted "new since last check" list shown in the UI. */
const LAST_RESULTS_MAX = 50;

/** Decode the persisted new-results JSON; malformed payloads degrade to []. */
function decodeLastResults(json: string | null): WatchedSearchResultItem[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: WatchedSearchResultItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      if (!isRecord(item)) continue;
      const r = item;
      if (typeof r.galleryId !== "string" || typeof r.title !== "string")
        continue;
      out.push({
        galleryId: r.galleryId,
        title: r.title,
        ...(typeof r.url === "string" ? { url: r.url } : {}),
        ...(typeof r.coverUrl === "string" ? { coverUrl: r.coverUrl } : {}),
        ...pageCountMetadata(r.pageCount),
      });
    }
    return out.slice(0, LAST_RESULTS_MAX);
  } catch {
    return [];
  }
}

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type WatchRow = typeof schema.watchedSearches.$inferSelect;
const ownedWatches = new Set<number>();
const SCHEDULE_BATCH_SIZE = 20;
const SCHEDULE_SWEEP_MS = 15_000;
const scheduleListeners = new Set<() => void>();

function notifyWatchedScheduleChanged(): void {
  for (const listener of scheduleListeners) {
    try {
      listener();
    } catch {
      /* listener errors must not break watch mutations */
    }
  }
}

// Saving or removing the account starts or stops E-Hentai watches waiting for it.
onEhentaiAccountChange(notifyWatchedScheduleChanged);

export function onWatchedScheduleChange(listener: () => void): () => void {
  scheduleListeners.add(listener);
  return () => {
    scheduleListeners.delete(listener);
  };
}

export class FollowingError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409
  ) {
    super(message);
  }
}

/**
 * A check of whether watches on a source wait, rather than run, because the
 * E-Hentai account they need isn't saved. The account is read at most once
 * per check, and only for a source that needs it: the read decrypts the
 * stored session.
 */
function accountWaitCheck(): (source: DoujinSource) => boolean {
  let saved: boolean | undefined;
  return (source) =>
    watchNeedsAccount(source) && !(saved ??= isAccountConfigured());
}

function rowToSummary(
  row: Omit<WatchRow, "lastResultsJson">,
  globalMinutes: number,
  needsAccount: boolean
): WatchedSearchSummary {
  const intervalMinutes = storedFollowingInterval(row.intervalMinutes);
  const effectiveIntervalMinutes = effectiveFollowingInterval(
    globalMinutes,
    row.pausedAt,
    intervalMinutes
  );
  return {
    id: row.id,
    source: parseDoujinSource(row.source),
    query: row.query,
    displayName: row.displayName,
    folderId: row.folderId,
    pausedAt: row.pausedAt,
    intervalMinutes,
    effectiveIntervalMinutes,
    notificationMode: storedNotificationMode(row.notificationMode),
    nextCheckAt: effectiveIntervalMinutes > 0 ? row.nextCheckAt : null,
    revision: row.revision,
    coverageLimit: FOLLOWING_SEARCH_LIMIT,
    lastCheckedAt: row.lastCheckedAt,
    lastResultCount: row.lastResultCount,
    lastNewCount: row.lastNewCount,
    lastFindsAt: row.lastFindsAt,
    lastAttemptedAt: row.lastAttemptedAt,
    lastFailedAt: row.lastFailedAt,
    lastError: row.lastError,
    needsAccount,
    seenCount: row.seenCount,
  };
}

function rowToWatch(
  row: WatchRow,
  globalMinutes: number,
  needsAccount: boolean
): WatchedSearch {
  return {
    ...rowToSummary(row, globalMinutes, needsAccount),
    lastResults: decodeLastResults(row.lastResultsJson),
  };
}

/** A watch this module just read or wrote; it can only be missing if it was removed meanwhile. */
function requireWatchedSearch(id: number): WatchedSearch {
  const watch = getWatchedSearch(id);
  if (!watch) throw new Error(`Watch ${id} no longer exists`);
  return watch;
}

export function getWatchedSearch(id: number): WatchedSearch | undefined {
  const db = getDb();
  const row = db
    .select()
    .from(schema.watchedSearches)
    .where(eq(schema.watchedSearches.id, id))
    .get();
  if (!row) return undefined;
  return rowToWatch(
    row,
    getWatchedSearchIntervalMinutes(),
    accountWaitCheck()(parseDoujinSource(row.source))
  );
}

/** True when every id names an existing watch (one query, for bulk request validation). */
export function watchedSearchesExist(ids: number[]): boolean {
  const unique = [...new Set(ids)];
  if (!unique.length) return true;
  const table = schema.watchedSearches;
  const row = getDb()
    .select({ n: sql<number>`count(*)` })
    .from(table)
    .where(inArray(table.id, unique))
    .get();
  return (row?.n ?? 0) === unique.length;
}

export function listWatchedSearches(): WatchedSearch[] {
  const rows = getDb()
    .select()
    .from(schema.watchedSearches)
    .orderBy(asc(schema.watchedSearches.id))
    .all();
  const globalMinutes = getWatchedSearchIntervalMinutes();
  const isAwaitingAccount = accountWaitCheck();
  return rows.map((row) =>
    rowToWatch(
      row,
      globalMinutes,
      isAwaitingAccount(parseDoujinSource(row.source))
    )
  );
}

/** Every watch without its latest finds, which are never read from the database. */
export function listWatchedSearchSummaries(): WatchedSearchSummary[] {
  const { lastResultsJson: _, ...columns } = getTableColumns(
    schema.watchedSearches
  );
  const rows = getDb()
    .select(columns)
    .from(schema.watchedSearches)
    .orderBy(asc(schema.watchedSearches.id))
    .all();
  const globalMinutes = getWatchedSearchIntervalMinutes();
  const isAwaitingAccount = accountWaitCheck();
  return rows.map((row) =>
    rowToSummary(
      row,
      globalMinutes,
      isAwaitingAccount(parseDoujinSource(row.source))
    )
  );
}

/**
 * Add a watch idempotently, with its first automatic attempt persisted. Only
 * Doujin Providers whose descriptor declares `watch` can gain watches; watches
 * that already exist elsewhere keep running.
 */
export function addWatchedSearch(
  source: DoujinSource,
  query: string
): WatchedSearch {
  const descriptor = doujinProviderDescriptors[source];
  if (!descriptor?.capabilities.watch)
    throw new FollowingError(
      `Watching isn’t available for ${descriptor?.name ?? source}.`,
      400
    );
  const accountReason = watchAccountReason(source);
  if (accountReason && !isAccountConfigured())
    throw new FollowingError(accountReason, 400);
  if (!query.trim()) throw new FollowingError("query is required", 400);
  query = normalizeWatchQuery(source, query);
  const db = getDb();
  // A watch saved before its query was normalized (an E-Hentai watch without a
  // language term) still covers this search; rows are never rewritten.
  const existing = db
    .select({
      id: schema.watchedSearches.id,
      query: schema.watchedSearches.query,
    })
    .from(schema.watchedSearches)
    .where(eq(schema.watchedSearches.source, source))
    .orderBy(asc(schema.watchedSearches.id))
    .all()
    .find((row) => sameWatchQuery(source, row.query, query));
  if (existing) return requireWatchedSearch(existing.id);
  const minutes = getWatchedSearchIntervalMinutes();
  db.insert(schema.watchedSearches)
    .values({
      source,
      query,
      nextCheckAt:
        minutes > 0
          ? new Date(Date.now() + minutes * 60_000).toISOString()
          : null,
    })
    .onConflictDoNothing()
    .run();
  const row = db
    .select()
    .from(schema.watchedSearches)
    .where(
      and(
        eq(schema.watchedSearches.source, source),
        eq(schema.watchedSearches.query, query)
      )
    )
    .get();
  if (!row) throw new Error(`Watch for ${source} "${query}" was not saved`);
  notifyWatchedScheduleChanged();
  return requireWatchedSearch(row.id);
}

/** Check a client's watch patch field by field; anything malformed is a 400. */
function parseWatchedSearchPatch(value: unknown): WatchedSearchPatch {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "expectedRevision",
          "displayName",
          "folderId",
          "paused",
          "intervalMinutes",
          "notificationMode",
        ].includes(key)
    ) ||
    !isNonNegativeInteger(value.expectedRevision)
  )
    throw new FollowingError(
      "Provide a valid watch patch and expectedRevision.",
      400
    );
  const { displayName, folderId, paused, intervalMinutes, notificationMode } =
    value;
  const patch: WatchedSearchPatch = {
    expectedRevision: value.expectedRevision,
  };
  if (displayName !== undefined) {
    if (
      displayName !== null &&
      (typeof displayName !== "string" || displayName.trim().length > 120)
    )
      throw new FollowingError(
        "Watch names must be at most 120 characters.",
        400
      );
    patch.displayName = displayName;
  }
  if (folderId !== undefined) {
    if (folderId !== null && !isPositiveId(folderId))
      throw new FollowingError("Invalid folder id.", 400);
    patch.folderId = folderId;
  }
  if (paused !== undefined) {
    if (typeof paused !== "boolean")
      throw new FollowingError("paused must be a boolean.", 400);
    patch.paused = paused;
  }
  if (intervalMinutes !== undefined) {
    if (
      intervalMinutes !== null &&
      !isOneOf(FOLLOWING_INTERVAL_MINUTES, intervalMinutes)
    )
      throw new FollowingError("Invalid watch interval.", 400);
    patch.intervalMinutes = intervalMinutes;
  }
  if (notificationMode !== undefined) {
    if (!isOneOf(NOTIFICATION_MODES, notificationMode))
      throw new FollowingError("Invalid notification mode.", 400);
    patch.notificationMode = notificationMode;
  }
  return patch;
}

/** Apply a client's watch patch; `input` is checked before anything changes. */
export function updateWatchedSearch(id: number, input: unknown): WatchedSearch {
  const patch = parseWatchedSearchPatch(input);
  const db = getDb();
  let changedSchedule = false;
  db.transaction((tx) => {
    const row = tx
      .select()
      .from(schema.watchedSearches)
      .where(eq(schema.watchedSearches.id, id))
      .get();
    if (!row) throw new FollowingError("Watched search not found.", 404);
    if (row.revision !== patch.expectedRevision)
      throw new FollowingError("Watch changed. Refresh and try again.", 409);
    if (
      patch.folderId != null &&
      !tx
        .select({ id: schema.watchedSearchFolders.id })
        .from(schema.watchedSearchFolders)
        .where(eq(schema.watchedSearchFolders.id, patch.folderId))
        .get()
    )
      throw new FollowingError("Folder not found.", 404);
    const pausedAt =
      patch.paused === undefined
        ? row.pausedAt
        : patch.paused
          ? (row.pausedAt ?? new Date().toISOString())
          : null;
    const intervalMinutes =
      patch.intervalMinutes === undefined
        ? row.intervalMinutes
        : patch.intervalMinutes;
    const reschedule =
      pausedAt !== row.pausedAt || intervalMinutes !== row.intervalMinutes;
    changedSchedule = reschedule;
    const minutes = effectiveFollowingInterval(
      getWatchedSearchIntervalMinutes(),
      pausedAt,
      storedFollowingInterval(intervalMinutes)
    );
    tx.update(schema.watchedSearches)
      .set({
        revision: row.revision + 1,
        pausedAt,
        intervalMinutes,
        ...(patch.notificationMode !== undefined
          ? { notificationMode: patch.notificationMode }
          : {}),
        ...(patch.displayName !== undefined
          ? { displayName: patch.displayName?.trim() || null }
          : {}),
        ...(patch.folderId !== undefined ? { folderId: patch.folderId } : {}),
        ...(reschedule
          ? {
              nextCheckAt:
                minutes > 0
                  ? new Date(Date.now() + minutes * 60_000).toISOString()
                  : null,
            }
          : {}),
      })
      .where(
        and(
          eq(schema.watchedSearches.id, id),
          eq(schema.watchedSearches.revision, patch.expectedRevision)
        )
      )
      .run();
  });
  if (changedSchedule) notifyWatchedScheduleChanged();
  return requireWatchedSearch(id);
}

/** Remove monitoring and seen IDs while retaining readable discovery/review history. */
export function removeWatchedSearch(
  id: number,
  expectedRevision: number
): boolean {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
    throw new FollowingError("Provide expectedRevision.", 400);
  const removed = getDb().transaction((tx) => {
    const row = tx
      .select()
      .from(schema.watchedSearches)
      .where(eq(schema.watchedSearches.id, id))
      .get();
    if (!row) return false;
    if (row.revision !== expectedRevision)
      throw new FollowingError("Watch changed. Refresh and try again.", 409);
    tx.update(schema.watchedSearchNew)
      .set({ watchLabel: row.displayName ?? row.query })
      .where(eq(schema.watchedSearchNew.searchId, id))
      .run();
    tx.delete(schema.watchedSearchSeen)
      .where(eq(schema.watchedSearchSeen.searchId, id))
      .run();
    tx.delete(schema.watchedSearches)
      .where(eq(schema.watchedSearches.id, id))
      .run();
    return true;
  });
  if (removed) notifyWatchedScheduleChanged();
  return removed;
}

export function listWatchedSearchFolders(): WatchedSearchFolder[] {
  return getDb()
    .select()
    .from(schema.watchedSearchFolders)
    .orderBy(
      asc(schema.watchedSearchFolders.position),
      asc(schema.watchedSearchFolders.id)
    )
    .all();
}

export function addWatchedSearchFolder(name: string): WatchedSearchFolder {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 120)
    throw new FollowingError("Folder names require 1–120 characters.", 400);
  return getDb().transaction((tx) => {
    const max = tx
      .select({
        position: sql<number>`coalesce(max(${schema.watchedSearchFolders.position}), -1)`,
      })
      .from(schema.watchedSearchFolders)
      .get();
    return tx
      .insert(schema.watchedSearchFolders)
      .values({ name: name.trim(), position: (max?.position ?? -1) + 1 })
      .returning()
      .get();
  });
}

/** Check a client's folder patch field by field; anything malformed is a 400. */
function parseWatchedSearchFolderPatch(
  value: unknown
): WatchedSearchFolderPatch {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !["expectedRevision", "name", "position"].includes(key)
    ) ||
    !isNonNegativeInteger(value.expectedRevision)
  )
    throw new FollowingError(
      "Provide a valid folder patch and expectedRevision.",
      400
    );
  const { name, position } = value;
  const patch: WatchedSearchFolderPatch = {
    expectedRevision: value.expectedRevision,
  };
  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 120)
      throw new FollowingError("Folder names require 1–120 characters.", 400);
    patch.name = name;
  }
  if (position !== undefined) {
    if (!isNonNegativeInteger(position))
      throw new FollowingError("Invalid folder position.", 400);
    patch.position = position;
  }
  return patch;
}

/** Apply a client's folder patch; `input` is checked before anything changes. */
export function patchWatchedSearchFolder(
  id: number,
  input: unknown
): WatchedSearchFolder {
  const patch = parseWatchedSearchFolderPatch(input);
  return getDb().transaction((tx) => {
    const folders = tx
      .select()
      .from(schema.watchedSearchFolders)
      .orderBy(
        asc(schema.watchedSearchFolders.position),
        asc(schema.watchedSearchFolders.id)
      )
      .all();
    const currentIndex = folders.findIndex((folder) => folder.id === id);
    if (currentIndex < 0) throw new FollowingError("Folder not found.", 404);
    const row = folders[currentIndex];
    if (row.revision !== patch.expectedRevision)
      throw new FollowingError("Folder changed. Refresh and try again.", 409);
    if (patch.position !== undefined && patch.position >= folders.length)
      throw new FollowingError("Invalid folder position.", 400);
    if (patch.position !== undefined) {
      folders.splice(currentIndex, 1);
      folders.splice(patch.position, 0, row);
    }
    const updatedAt = new Date().toISOString();
    for (let position = 0; position < folders.length; position++) {
      const folder = folders[position];
      if (folder.id !== id && folder.position === position) continue;
      tx.update(schema.watchedSearchFolders)
        .set({
          position,
          revision: folder.revision + 1,
          updatedAt,
          ...(folder.id === id && patch.name !== undefined
            ? { name: patch.name.trim() }
            : {}),
        })
        .where(
          and(
            eq(schema.watchedSearchFolders.id, folder.id),
            eq(schema.watchedSearchFolders.revision, folder.revision)
          )
        )
        .run();
    }
    const updated = tx
      .select()
      .from(schema.watchedSearchFolders)
      .where(eq(schema.watchedSearchFolders.id, id))
      .get();
    if (!updated) throw new Error(`Folder ${id} no longer exists`);
    return updated;
  });
}

export function removeWatchedSearchFolder(
  id: number,
  expectedRevision: number
): boolean {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
    throw new FollowingError("Provide expectedRevision.", 400);
  return getDb().transaction((tx) => {
    const row = tx
      .select()
      .from(schema.watchedSearchFolders)
      .where(eq(schema.watchedSearchFolders.id, id))
      .get();
    if (!row) return false;
    if (row.revision !== expectedRevision)
      throw new FollowingError("Folder changed. Refresh and try again.", 409);
    tx.update(schema.watchedSearches)
      .set({
        folderId: null,
        revision: sql`${schema.watchedSearches.revision} + 1`,
      })
      .where(eq(schema.watchedSearches.folderId, id))
      .run();
    tx.delete(schema.watchedSearchFolders)
      .where(eq(schema.watchedSearchFolders.id, id))
      .run();
    return true;
  });
}

/** Preserve future work on restart; spread overdue work across bounded sweeps. */
export function initializeWatchedSchedule(now = Date.now()): void {
  const minutes = getWatchedSearchIntervalMinutes();
  getDb().transaction((tx) => {
    const rows = tx
      .select()
      .from(schema.watchedSearches)
      .orderBy(
        asc(schema.watchedSearches.nextCheckAt),
        asc(schema.watchedSearches.id)
      )
      .all();
    let overdue = 0;
    for (const row of rows) {
      const effective = effectiveFollowingInterval(
        minutes,
        row.pausedAt,
        storedFollowingInterval(row.intervalMinutes)
      );
      if (effective === 0) {
        if (row.nextCheckAt !== null)
          tx.update(schema.watchedSearches)
            .set({ nextCheckAt: null })
            .where(eq(schema.watchedSearches.id, row.id))
            .run();
      } else if (
        row.nextCheckAt === null ||
        !Number.isFinite(Date.parse(row.nextCheckAt)) ||
        Date.parse(row.nextCheckAt) <= now
      ) {
        const nextCheckAt = new Date(
          now + Math.floor(overdue++ / SCHEDULE_BATCH_SIZE) * SCHEDULE_SWEEP_MS
        ).toISOString();
        tx.update(schema.watchedSearches)
          .set({ nextCheckAt })
          .where(eq(schema.watchedSearches.id, row.id))
          .run();
      }
    }
  });
  notifyWatchedScheduleChanged();
}

export function rescheduleWatchedSearches(now = Date.now()): void {
  const minutes = getWatchedSearchIntervalMinutes();
  getDb().transaction((tx) => {
    for (const row of tx.select().from(schema.watchedSearches).all()) {
      const effective = effectiveFollowingInterval(
        minutes,
        row.pausedAt,
        storedFollowingInterval(row.intervalMinutes)
      );
      tx.update(schema.watchedSearches)
        .set({
          nextCheckAt:
            effective > 0
              ? new Date(now + effective * 60_000).toISOString()
              : null,
        })
        .where(eq(schema.watchedSearches.id, row.id))
        .run();
    }
  });
  notifyWatchedScheduleChanged();
}

/**
 * SQL filter that leaves out watches needing the E-Hentai account while none
 * is saved. They keep their due time but leave the schedule, so a sweep
 * doesn't re-run straight away just to skip them, and they can't crowd other
 * watches out of a batch. Saving an account wakes the schedule (see
 * `onEhentaiAccountChange`).
 */
function excludeAccountlessWatches() {
  return !ACCOUNT_WATCH_SOURCES.length || isAccountConfigured()
    ? undefined
    : notInArray(schema.watchedSearches.source, [...ACCOUNT_WATCH_SOURCES]);
}

export function dueWatchedSearchIds(
  now = Date.now(),
  limit = SCHEDULE_BATCH_SIZE
): number[] {
  if (
    getWatchedSearchIntervalMinutes() === 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    return [];
  const table = schema.watchedSearches;
  return getDb()
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        sql`${table.pausedAt} IS NULL`,
        lte(table.nextCheckAt, new Date(now).toISOString()),
        ownedWatches.size ? notInArray(table.id, [...ownedWatches]) : undefined,
        excludeAccountlessWatches()
      )
    )
    .orderBy(asc(table.nextCheckAt), asc(table.id))
    .limit(Math.min(limit, FOLLOWING_TARGET_LIMIT))
    .all()
    .map((row) => row.id);
}

/** Epoch ms of the earliest due/upcoming watch check, or null when automatic checks are inactive. */
export function nextWatchedSearchDueAt(now = Date.now()): number | null {
  if (getWatchedSearchIntervalMinutes() === 0) return null;
  const table = schema.watchedSearches;
  const row = getDb()
    .select({ nextCheckAt: table.nextCheckAt })
    .from(table)
    .where(
      and(
        sql`${table.pausedAt} IS NULL`,
        sql`${table.nextCheckAt} IS NOT NULL`,
        ownedWatches.size ? notInArray(table.id, [...ownedWatches]) : undefined,
        excludeAccountlessWatches()
      )
    )
    .orderBy(asc(table.nextCheckAt))
    .limit(1)
    .get();
  if (!row?.nextCheckAt) return null;
  const ms = Date.parse(row.nextCheckAt);
  return Number.isFinite(ms) ? Math.max(now, ms) : now;
}

/**
 * Pure diff: which current results are new for a watch. First runs seed the
 * seen set without reporting (no backlog spam); later runs report exactly the
 * ids never seen before.
 */
export function diffSeenResults(
  firstRun: boolean,
  currentIds: string[],
  seenIds: Set<string>
): string[] {
  if (firstRun) return [];
  return currentIds.filter((id) => !seenIds.has(id));
}

/**
 * Upload-age threshold for "new" results. Provider index hiccups (e.g. hitomi.la
 * serving a mid-rebuild search window) can push old galleries back into the top-N;
 * those are not real releases, so results uploaded longer ago are suppressed from
 * pings and feeds. Unknown dates fail open — a missing field never hides a find.
 */
const STALE_UPLOAD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** True when the result's upload date is older than the staleness threshold; unknown dates are not stale. */
export function isStaleUpload(
  uploadedAt: string | undefined,
  now: number = Date.now()
): boolean {
  if (!uploadedAt) return false;
  const t = Date.parse(uploadedAt);
  return !Number.isNaN(t) && now - t > STALE_UPLOAD_MAX_AGE_MS;
}

/** Watches a Doujin Provider's lane checks at once, from its descriptor. */
const laneConcurrency = (source: string) =>
  isDoujinSource(source)
    ? doujinProviderDescriptors[source].watchCheckConcurrency
    : 1;

interface CheckResult {
  checked: number;
  notified: number;
  newGalleries: number;
  failed: number;
  notificationFailed: number;
  notificationUnknown: number;
  betterEditions: number;
}

const escape = (value: string, limit: number) =>
  value.slice(0, limit).replace(/[\\`*_~[\]()<>]/g, "\\$&");

/** Manual checks include explicit paused targets; scheduled work must still be due. */
export async function checkWatchedSearches(
  log: LogFn,
  isCancelled?: () => boolean,
  onProgress?: (current: number, total: number) => void,
  command: CheckWatchedSearchesCommand = {},
  /** Ends a wait for Discord at once; `isCancelled` is polled between steps. */
  signal?: AbortSignal
): Promise<CheckResult> {
  const db = getDb();
  const mode = command.mode ?? "manual";
  const explicit = command.watchIds !== undefined;
  const table = schema.watchedSearches;
  const targets = explicit
    ? [...new Set(command.watchIds)]
    : mode === "due"
      ? dueWatchedSearchIds()
      : db
          .select({ id: table.id })
          .from(table)
          .where(sql`${table.pausedAt} IS NULL`)
          .orderBy(asc(table.id))
          .all()
          .map((row) => row.id);
  const isAwaitingAccount = accountWaitCheck();
  const result: CheckResult = {
    checked: 0,
    notified: 0,
    newGalleries: 0,
    failed: 0,
    notificationFailed: 0,
    notificationUnknown: 0,
    betterEditions: 0,
  };
  /** Per-target fresh finds, merged in target order for one better-edition check once every lane finishes. */
  const freshByTarget = new Map<
    number,
    { source: string; finds: DoujinSearchResult[] }
  >();
  const notifications = new Map<
    string,
    {
      gallery: DoujinSearchResult;
      source: string;
      settings: NotificationSettings;
      watches: { id: number; revision: number }[];
    }
  >();
  /** Per-target finds to notify, merged in target order once every lane finishes. */
  const foundByTarget = new Map<
    number,
    {
      key: string;
      gallery: DoujinSearchResult;
      source: string;
      watch: { id: number; revision: number };
    }[]
  >();
  let started = 0;
  const checkTarget = async (id: number): Promise<void> => {
    if (isCancelled?.()) throw new JobCancelled();
    onProgress?.(started++, targets.length);
    if (isCancelled?.()) throw new JobCancelled();
    if (ownedWatches.has(id)) {
      log("warn", `Watch ${id} is already being checked; skipped`);
      return;
    }
    const watch = db.select().from(table).where(eq(table.id, id)).get();
    if (!watch || (!explicit && watch.pausedAt !== null)) return;
    if (
      mode === "due" &&
      (effectiveFollowingInterval(
        getWatchedSearchIntervalMinutes(),
        watch.pausedAt,
        storedFollowingInterval(watch.intervalMinutes)
      ) === 0 ||
        watch.nextCheckAt === null ||
        Date.parse(watch.nextCheckAt) > Date.now() ||
        !Number.isFinite(Date.parse(watch.nextCheckAt)))
    )
      return;
    // Not a failure: the watch keeps its schedule and runs once an account is saved.
    if (isAwaitingAccount(parseDoujinSource(watch.source))) {
      log("info", `Watch ${id} "${watch.query}" needs an E-Hentai account`);
      return;
    }
    ownedWatches.add(id);
    try {
      let results: DoujinSearchResult[];
      try {
        const provider = getDoujinProvider(watch.source);
        if (!provider) throw new Error(`Unknown source: ${watch.source}`);
        results = (
          await provider.search(watch.query, FOLLOWING_SEARCH_LIMIT)
        ).slice(0, FOLLOWING_SEARCH_LIMIT);
      } catch (error) {
        if (isCancelled?.()) throw new JobCancelled();
        const latest = db.select().from(table).where(eq(table.id, id)).get();
        if (
          !latest ||
          latest.revision !== watch.revision ||
          (mode === "due" &&
            (getWatchedSearchIntervalMinutes() === 0 ||
              latest.pausedAt !== null ||
              latest.nextCheckAt === null ||
              Date.parse(latest.nextCheckAt) > Date.now()))
        )
          return;
        const now = Date.now(),
          attemptedAt = new Date(now).toISOString();
        const minutes = effectiveFollowingInterval(
          getWatchedSearchIntervalMinutes(),
          latest.pausedAt,
          storedFollowingInterval(latest.intervalMinutes)
        );
        const message = error instanceof Error ? error.message : String(error);
        db.update(table)
          .set({
            lastError: message,
            lastAttemptedAt: attemptedAt,
            lastFailedAt: attemptedAt,
            nextCheckAt:
              minutes > 0
                ? new Date(now + minutes * 60_000).toISOString()
                : null,
          })
          .where(and(eq(table.id, id), eq(table.revision, watch.revision)))
          .run();
        result.failed++;
        log("error", `Watch ${id} "${watch.query}" failed: ${message}`);
        return;
      }
      if (isCancelled?.()) throw new JobCancelled();
      const latest = db.select().from(table).where(eq(table.id, id)).get();
      if (
        !latest ||
        latest.revision !== watch.revision ||
        (mode === "due" &&
          (getWatchedSearchIntervalMinutes() === 0 ||
            latest.pausedAt !== null ||
            latest.nextCheckAt === null ||
            Date.parse(latest.nextCheckAt) > Date.now()))
      )
        return;
      const now = Date.now(),
        checkedAt = new Date(now).toISOString();
      const byId = new Map(
        results.map((gallery) => [gallery.galleryId, gallery])
      );
      const ids = [...byId.keys()];
      const firstRun = latest.lastCheckedAt === null;
      const seenIds = ids.length
        ? new Set(
            db
              .select({ galleryId: schema.watchedSearchSeen.galleryId })
              .from(schema.watchedSearchSeen)
              .where(
                and(
                  eq(schema.watchedSearchSeen.searchId, id),
                  inArray(schema.watchedSearchSeen.galleryId, ids)
                )
              )
              .all()
              .map((row) => row.galleryId)
          )
        : new Set<string>();
      const newIds = diffSeenResults(firstRun, ids, seenIds);
      const fresh = newIds
        .map((galleryId) => byId.get(galleryId))
        .filter(
          (gallery): gallery is DoujinSearchResult =>
            gallery !== undefined && !isStaleUpload(gallery.uploadedAt, now)
        );
      const freshIds = fresh.map((gallery) => gallery.galleryId);
      const lastResults: WatchedSearchResultItem[] = fresh
        .slice(0, LAST_RESULTS_MAX)
        .map((gallery) => {
          const { galleryId } = gallery;
          return {
            galleryId,
            title: gallery.title || galleryId,
            ...(gallery.url ? { url: gallery.url } : {}),
            ...(gallery.coverUrl ? { coverUrl: gallery.coverUrl } : {}),
            ...pageCountMetadata(gallery.pageCount),
          };
        });
      const minutes = effectiveFollowingInterval(
        getWatchedSearchIntervalMinutes(),
        latest.pausedAt,
        storedFollowingInterval(latest.intervalMinutes)
      );
      db.transaction((tx) => {
        // No await occurs between the final ownership/revision check and commit.
        if (ids.length)
          tx.insert(schema.watchedSearchSeen)
            .values(
              ids.map((galleryId) => ({
                searchId: id,
                source: latest.source,
                galleryId,
              }))
            )
            .onConflictDoNothing()
            .run();
        const seenCount = pruneSeen(id, tx);
        if (freshIds.length) {
          const reviewedRows = tx
            .select({
              galleryId: schema.watchedSearchNew.galleryId,
              reviewedAt: schema.watchedSearchNew.reviewedAt,
            })
            .from(schema.watchedSearchNew)
            .where(
              and(
                eq(schema.watchedSearchNew.source, latest.source),
                inArray(schema.watchedSearchNew.galleryId, freshIds),
                sql`${schema.watchedSearchNew.reviewedAt} IS NOT NULL`
              )
            )
            .all();
          const reviewedByGallery = new Map(
            reviewedRows.map((row) => [row.galleryId, row.reviewedAt])
          );
          tx.insert(schema.watchedSearchNew)
            .values(
              fresh.map((gallery) => {
                const { galleryId } = gallery;
                return {
                  searchId: id,
                  source: latest.source,
                  query: latest.query,
                  watchLabel: latest.displayName ?? latest.query,
                  galleryId,
                  title: gallery.title || galleryId,
                  url: gallery.url ?? null,
                  coverUrl: gallery.coverUrl ?? null,
                  ...pageCountMetadata(gallery.pageCount),
                  artistsJson: JSON.stringify(gallery.artists ?? []),
                  language: gallery.language ?? null,
                  reviewedAt: reviewedByGallery.get(galleryId) ?? null,
                  foundAt: checkedAt,
                };
              })
            )
            .onConflictDoNothing()
            .run();
        }
        // Only metadata already present in search results is used; never hydrate
        // galleries. Only finds still missing artists or language are touched,
        // and only their missing fields are filled.
        const enrichableIds = [...byId.values()]
          .filter((g) => g.artists?.length || g.language)
          .map((g) => g.galleryId);
        if (enrichableIds.length) {
          const discoveries = schema.watchedSearchNew;
          const missing = tx
            .selectDistinct({
              galleryId: discoveries.galleryId,
              missingArtists: sql<number>`${discoveries.artistsJson} = '[]'`,
              missingLanguage: sql<number>`${discoveries.language} IS NULL`,
            })
            .from(discoveries)
            .where(
              and(
                eq(discoveries.source, latest.source),
                inArray(discoveries.galleryId, enrichableIds),
                sql`(${discoveries.artistsJson} = '[]' OR ${discoveries.language} IS NULL)`
              )
            )
            .all();
          for (const row of missing) {
            const gallery = byId.get(row.galleryId);
            if (!gallery) continue;
            const identity = and(
              eq(discoveries.source, latest.source),
              eq(discoveries.galleryId, row.galleryId)
            );
            if (row.missingArtists && gallery.artists?.length)
              tx.update(discoveries)
                .set({ artistsJson: JSON.stringify(gallery.artists) })
                .where(and(identity, sql`${discoveries.artistsJson} = '[]'`))
                .run();
            if (row.missingLanguage && gallery.language)
              tx.update(discoveries)
                .set({ language: gallery.language })
                .where(and(identity, sql`${discoveries.language} IS NULL`))
                .run();
          }
        }
        tx.update(table)
          .set({
            seenCount,
            lastCheckedAt: checkedAt,
            lastAttemptedAt: checkedAt,
            lastError: null,
            lastNewCount: freshIds.length,
            lastResultCount: ids.length,
            nextCheckAt:
              minutes > 0
                ? new Date(now + minutes * 60_000).toISOString()
                : null,
            ...(firstRun || lastResults.length
              ? { lastResultsJson: JSON.stringify(lastResults) }
              : {}),
            ...(freshIds.length ? { lastFindsAt: checkedAt } : {}),
          })
          .where(and(eq(table.id, id), eq(table.revision, latest.revision)))
          .run();
      });
      result.checked++;
      result.newGalleries += freshIds.length;
      freshByTarget.set(id, { source: latest.source, finds: fresh });
      if (
        latest.pausedAt === null &&
        latest.notificationMode === "immediate" &&
        !(mode === "due" && getWatchedSearchIntervalMinutes() === 0)
      ) {
        foundByTarget.set(
          id,
          fresh.map((gallery) => ({
            key: JSON.stringify([latest.source, gallery.galleryId]),
            gallery,
            source: latest.source,
            watch: { id: latest.id, revision: latest.revision },
          }))
        );
      }
      if (newIds.length > freshIds.length)
        log(
          "warn",
          `Watch ${id} "${latest.query}": suppressed ${newIds.length - freshIds.length} old upload(s) re-entering the result window (provider index hiccup)`
        );
      log(
        firstRun ? "info" : "success",
        `Watch ${id} "${latest.query}": ${ids.length} result(s), ${freshIds.length} new${firstRun ? " (seeded)" : ""}`
      );
      if (isCancelled?.()) throw new JobCancelled();
    } finally {
      ownedWatches.delete(id);
    }
  };
  // Doujin Providers rate-limit independently, so each source runs as its own
  // lane and lanes run concurrently. A lane starts its targets in order, as
  // many at a time as its descriptor's watchCheckConcurrency allows.
  const sources = new Map<number, string>();
  for (let i = 0; i < targets.length; i += 500) {
    const chunk = targets.slice(i, i + 500);
    for (const row of db
      .select({ id: table.id, source: table.source })
      .from(table)
      .where(inArray(table.id, chunk))
      .all())
      sources.set(row.id, row.source);
  }
  const lanes = new Map<string, number[]>();
  for (const id of targets) {
    const source = sources.get(id) ?? "";
    const lane = lanes.get(source);
    if (lane) lane.push(id);
    else lanes.set(source, [id]);
  }
  let laneFailed = false;
  try {
    const settled = await Promise.allSettled(
      [...lanes].flatMap(([source, lane]) => {
        let next = 0;
        const worker = async () => {
          while (next < lane.length) {
            // One failure or cancellation stops every worker at its next target.
            if (laneFailed) return;
            const id = lane[next++];
            try {
              await checkTarget(id);
            } catch (error) {
              laneFailed = true;
              throw error;
            }
          }
        };
        return Array.from(
          { length: Math.min(laneConcurrency(source), lane.length) },
          worker
        );
      })
    );
    const failure = settled.find(
      (outcome): outcome is PromiseRejectedResult =>
        outcome.status === "rejected"
    );
    if (failure) throw failure.reason;
    /** Every fresh find, for one better-edition check against the library. */
    const freshFinds = new Map<string, DoujinSearchResult>();
    for (const id of targets) {
      const fresh = freshByTarget.get(id);
      if (fresh)
        for (const gallery of fresh.finds)
          freshFinds.set(
            JSON.stringify([fresh.source, gallery.galleryId]),
            gallery
          );
      for (const found of foundByTarget.get(id) ?? []) {
        const candidate = notifications.get(found.key) ?? {
          gallery: found.gallery,
          source: found.source,
          settings: getNotificationSettings(),
          watches: [],
        };
        candidate.watches.push(found.watch);
        notifications.set(found.key, candidate);
      }
    }
    // Finds that improve on an owned copy (uncensored/decensored editions) are
    // recorded on the discovery so Home, the feed and Discord can call them out.
    const betterEditions = await recordBetterEditions(
      [...freshFinds.values()],
      log
    );
    result.betterEditions = betterEditions.size;
    // Discoveries and check results are committed before Discord is contacted.
    // The normal Task records outcomes; there is no delivery queue or backlog replay.
    // Watches are re-checked after every lane finishes, and again after a wait
    // for Discord, so a pause or edit made meanwhile still suppresses
    // the notifications that have not been sent.
    const notifyingIds = [
      ...new Set(
        [...notifications.values()].flatMap((candidate) =>
          candidate.watches.map((snapshot) => snapshot.id)
        )
      ),
    ];
    const watchesById = new Map<
      number,
      {
        id: number;
        revision: number;
        pausedAt: string | null;
        notificationMode: string;
        displayName: string | null;
        query: string;
      }
    >();
    const readWatches = () => {
      watchesById.clear();
      for (let i = 0; i < notifyingIds.length; i += 500) {
        for (const watch of db
          .select({
            id: table.id,
            revision: table.revision,
            pausedAt: table.pausedAt,
            notificationMode: table.notificationMode,
            displayName: table.displayName,
            query: table.query,
          })
          .from(table)
          .where(inArray(table.id, notifyingIds.slice(i, i + 500)))
          .all()) {
          watchesById.set(watch.id, watch);
        }
      }
    };
    readWatches();
    let waited = false;
    for (const candidate of notifications.values()) {
      if (isCancelled?.()) throw new JobCancelled();
      if (waited) readWatches();
      waited = false;
      const current = candidate.watches.flatMap((snapshot) => {
        const watch = watchesById.get(snapshot.id);
        return watch &&
          watch.revision === snapshot.revision &&
          watch.pausedAt === null &&
          watch.notificationMode === "immediate"
          ? [watch]
          : [];
      });
      if (!current.length) continue;
      const discoveries = schema.watchedSearchNew;
      const identity = and(
        eq(discoveries.source, candidate.source),
        eq(discoveries.galleryId, candidate.gallery.galleryId)
      );
      const claimed = db.transaction((tx) => {
        if (
          tx
            .select({ id: discoveries.id })
            .from(discoveries)
            .where(
              and(
                identity,
                sql`${discoveries.notificationAttemptedAt} IS NOT NULL`
              )
            )
            .get()
        )
          return false;
        return (
          tx
            .update(discoveries)
            .set({
              notificationAttemptedAt: new Date(Date.now()).toISOString(),
            })
            .where(identity)
            .run().changes > 0
        );
      });
      if (!claimed) continue;
      const gallery = candidate.gallery;
      const label = [
        ...new Set(current.map((watch) => watch.displayName ?? watch.query)),
      ].join(", ");
      const title = escape(gallery.title, 100);
      // encodeURIComponent leaves brackets as they are, and a closing one
      // would end the Markdown link early.
      const url =
        gallery.url && /^https?:\/\//i.test(gallery.url)
          ? gallery.url.replace(/[()\s]/g, (char) =>
              char === "("
                ? "%28"
                : char === ")"
                  ? "%29"
                  : encodeURIComponent(char)
            )
          : null;
      const better = betterEditions.get(
        `${candidate.source}:${gallery.galleryId}`
      );
      try {
        const outcome = await notify(
          {
            title: better ? "Better edition in Following" : "New in Following",
            success: true,
            description: `${better ? "Uncensored edition of a gallery you own" : "1 new gallery"}\n${url && url.length < 300 ? `[${title}](${url})` : title}${better ? `\nYou own: ${escape(better.title, 160)}` : ""}\nVia ${escape(label, 180)}`,
          },
          {
            expected: {
              revision: candidate.settings.revision,
              destinationIdentity: candidate.settings.destinationIdentity,
            },
            signal,
            onRateLimit: (waitMs) => {
              waited = true;
              log("info", describeRateLimit(waitMs));
            },
          }
        );
        if (outcome.status === "delivered") {
          result.notified++;
          log(
            "success",
            `Discord notification sent for ${gallery.title} · ${label}`
          );
        }
      } catch (error) {
        // Cancelling the Task ended the wait for Discord.
        if (signal?.aborted && !(error instanceof NotificationFailure))
          throw error;
        const unknown =
          !(error instanceof NotificationFailure) ||
          error.outcome === "unknown";
        if (unknown) result.notificationUnknown++;
        else result.notificationFailed++;
        log(
          "warn",
          `Discord ${unknown ? "delivery uncertain" : "notification failed"} for ${gallery.title}: ${error instanceof NotificationFailure ? error.message : "No delivery confirmation."}`
        );
      }
    }
    onProgress?.(targets.length, targets.length);
    return result;
  } finally {
    notifyWatchedScheduleChanged();
  }
}

/** Check fresh finds against the library once; a failed check never fails the watch check. */
async function recordBetterEditions(
  finds: DoujinSearchResult[],
  log: LogFn
): Promise<Map<string, BetterEditionOf>> {
  if (!finds.length) return new Map();
  let better: Map<string, BetterEditionOf>;
  try {
    better = await findBetterEditions(
      finds.map((gallery) => ({
        source: gallery.source,
        galleryId: gallery.galleryId,
        title: gallery.title,
        artists: gallery.artists ?? [],
        language: gallery.language,
        ...pageCountMetadata(gallery.pageCount),
        tags: gallery.tags ?? [],
      }))
    );
  } catch (error) {
    log(
      "warn",
      `Could not compare new finds with your library for better editions: ${error instanceof Error ? error.message : String(error)}`
    );
    return new Map();
  }
  if (!better.size) return better;
  const table = schema.watchedSearchNew;
  getDb().transaction((tx) => {
    for (const [key, owned] of better) {
      const [source, ...rest] = key.split(":");
      tx.update(table)
        .set({ betterEditionJson: JSON.stringify({ title: owned.title }) })
        .where(
          and(eq(table.source, source), eq(table.galleryId, rest.join(":")))
        )
        .run();
    }
  });
  const findByKey = new Map(
    finds.map((gallery) => [`${gallery.source}:${gallery.galleryId}`, gallery])
  );
  for (const [key, owned] of better)
    log(
      "success",
      `Better edition found: ${findByKey.get(key)?.title ?? key} improves on “${owned.title}”`
    );
  return better;
}

/**
 * Keep the seen table bounded: drop the oldest rows beyond the retention cap.
 * Returns how many seen rows the watch keeps, for its stored seen count.
 */
function pruneSeen(searchId: number, db: Transaction): number {
  // COUNT instead of loading every seen row just to call .all().length.
  const counted = db
    .select({ n: sql<number>`count(*)` })
    .from(schema.watchedSearchSeen)
    .where(eq(schema.watchedSearchSeen.searchId, searchId))
    .get();
  const count = counted?.n ?? 0;
  if (count <= SEEN_RETENTION) return count;
  const excess = count - SEEN_PRUNE_TO;
  const oldest = db
    .select({ id: schema.watchedSearchSeen.id })
    .from(schema.watchedSearchSeen)
    .where(eq(schema.watchedSearchSeen.searchId, searchId))
    .orderBy(asc(schema.watchedSearchSeen.id))
    .limit(excess)
    .all();
  const ids = oldest.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    db.delete(schema.watchedSearchSeen)
      .where(inArray(schema.watchedSearchSeen.id, ids.slice(i, i + 500)))
      .run();
  }
  return count - ids.length;
}

type FeedRow = Pick<
  typeof schema.watchedSearchNew.$inferSelect,
  | "source"
  | "galleryId"
  | "title"
  | "url"
  | "coverUrl"
  | "pageCount"
  | "query"
  | "watchLabel"
  | "foundAt"
  | "searchId"
  | "artistsJson"
  | "language"
  | "reviewedAt"
  | "betterEditionJson"
>;

function betterEditionOf(
  json: string | null
): WatchedNewGallery["betterEditionOf"] {
  if (!json) return undefined;
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) && typeof value.title === "string"
      ? { title: value.title }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Read current labels/membership when possible and snapshots after watch removal. */
function feedItem(
  r: FeedRow,
  watch: Pick<WatchRow, "displayName" | "query"> | undefined
): WatchedNewGallery {
  let artists: string[] = [];
  try {
    const values: unknown = JSON.parse(r.artistsJson);
    if (Array.isArray(values))
      artists = values.filter(
        (artist): artist is string => typeof artist === "string"
      );
  } catch {
    /* Old metadata may be incomplete. */
  }
  const better = betterEditionOf(r.betterEditionJson);
  return {
    source: parseDoujinSource(r.source),
    galleryId: r.galleryId,
    title: r.title,
    ...(r.url ? { url: r.url } : {}),
    ...(r.coverUrl ? { coverUrl: r.coverUrl } : {}),
    ...pageCountMetadata(r.pageCount),
    query: r.query,
    watchLabel: watch
      ? (watch.displayName ?? watch.query)
      : r.watchLabel || r.query,
    watchRemoved: !watch,
    foundAt: r.foundAt,
    searchId: r.searchId,
    artists,
    ...(r.language ? { language: r.language } : {}),
    reviewedAt: r.reviewedAt,
    ...(better ? { betterEditionOf: better } : {}),
  };
}

type RetainedWatch = Omit<
  WatchedGalleryFeed["watches"][number],
  "folderId" | "removed"
>;

/**
 * History counts per feed filter and removed watches that still have retained
 * finds, read from the finds a watch recorded and from which watches exist and
 * how they are filed. Triggers report every write to those columns, whichever
 * module or statement makes it; a review or enrichment changes neither.
 */
const FOLLOWING_FEED = "module:following_feed";
trackTopic(FOLLOWING_FEED, [
  ...(["INSERT", "DELETE"] as const).flatMap((event) => [
    { table: "watched_search_new", event },
    { table: "watched_searches", event },
  ]),
  {
    table: "watched_search_new",
    event: "UPDATE",
    columns: ["search_id", "source", "gallery_id", "query", "watch_label"],
  },
  { table: "watched_searches", event: "UPDATE", columns: ["id", "folder_id"] },
]);

let feedCache: {
  revision: number;
  historyCounts: Map<string, number>;
  retained: RetainedWatch[] | undefined;
} = { revision: -1, historyCounts: new Map(), retained: undefined };

/** The feed cache, emptied first when its rows were written since it was filled. */
function currentFeedCache(): typeof feedCache {
  const revision = topicRevision(FOLLOWING_FEED);
  if (feedCache.revision !== revision)
    feedCache = { revision, historyCounts: new Map(), retained: undefined };
  return feedCache;
}

function retainedWatches(db: Db): RetainedWatch[] {
  const cache = currentFeedCache();
  if (cache.retained) return cache.retained;
  const table = schema.watchedSearchNew,
    watch = schema.watchedSearches;
  cache.retained = db
    .select({
      id: table.searchId,
      query: table.query,
      source: table.source,
      watchLabel: table.watchLabel,
    })
    .from(table)
    .where(
      sql`NOT EXISTS (SELECT 1 FROM ${watch} WHERE ${watch.id} = ${table.searchId})`
    )
    .groupBy(table.searchId)
    .orderBy(table.searchId)
    .all()
    .map((row) => ({
      ...row,
      source: parseDoujinSource(row.source),
      watchLabel: row.watchLabel || row.query,
    }));
  return cache.retained;
}

/** Source, watch and folder filters; they apply before winner selection. */
function feedFilters(options: FollowingFeedOptions): SQL | undefined {
  const table = schema.watchedSearchNew,
    watch = schema.watchedSearches;
  return and(
    options.source ? eq(table.source, options.source) : undefined,
    options.searchId !== undefined
      ? eq(table.searchId, options.searchId)
      : undefined,
    options.folderId === "unfiled"
      ? sql`NOT EXISTS (SELECT 1 FROM ${watch} WHERE ${watch.id} = ${table.searchId} AND ${watch.folderId} IS NOT NULL)`
      : options.folderId !== undefined
        ? sql`EXISTS (SELECT 1 FROM ${watch} WHERE ${watch.id} = ${table.searchId} AND ${watch.folderId} = ${options.folderId})`
        : undefined
  );
}

function historyFilterKey(options: FollowingFeedOptions): string {
  return JSON.stringify([
    options.source ?? null,
    options.searchId ?? null,
    options.folderId ?? null,
  ]);
}

/** History count for these filters: distinct galleries ever found, read from the cache when it is current. */
function cachedHistoryCount(db: Db, options: FollowingFeedOptions): number {
  const key = historyFilterKey(options);
  const { historyCounts } = currentFeedCache();
  const cached = historyCounts.get(key);
  if (cached !== undefined) return cached;
  const filters = feedFilters(options);
  const count =
    db.get<{ n: number }>(
      sql`SELECT count(*) AS n FROM (SELECT 1 FROM watched_search_new ${filters ? sql`WHERE ${filters}` : sql``} GROUP BY source, gallery_id)`
    )?.n ?? 0;
  if (historyCounts.size >= 256) historyCounts.clear();
  historyCounts.set(key, count);
  return count;
}

const DISCOVERIES = "module:watched_search_new";
const WATCHES = "module:watched_searches";
const FOLDERS = "module:watched_search_folders";
const writes = ["INSERT", "UPDATE", "DELETE"] as const;
trackTopic(
  DISCOVERIES,
  writes.map((event) => ({ table: "watched_search_new", event }))
);
trackTopic(
  FOLDERS,
  writes.map((event) => ({ table: "watched_search_folders", event }))
);
trackTopic(WATCHES, [
  ...writes.map((event) => ({ table: "watched_searches", event })),
  // Watch summaries also expose the effective interval and account requirement.
  ...writes.map((event) => ({
    table: "key_value_store",
    event,
    when: `${event === "DELETE" ? "OLD" : "NEW"}.key IN ('watchedSearchIntervalMinutes', 'ehentai_account')`,
  })),
]);

/** HTTP polling tracks full rows, including latest results, reviews and enrichment. */
export function followingRevision(): number {
  return topicRevision(WATCHES, FOLDERS, DISCOVERIES);
}

function inboxWinners(options: FollowingFeedOptions): SQL {
  const index =
    options.searchId === undefined
      ? sql`idx_watched_search_new_unreviewed`
      : sql`idx_watched_search_new_watch_inbox`;
  const filters = feedFilters(options);
  // A watch can only report a gallery once. Overlapping watches share review
  // state, but only the newest matching find decides Better Edition status.
  const scoped = sql`FROM watched_search_new INDEXED BY ${index}
    WHERE reviewed_at IS NULL ${filters ? sql`AND ${filters}` : sql``}`;
  if (options.searchId !== undefined)
    return sql`SELECT id, found_at, better_edition_json IS NOT NULL AS better ${scoped}`;
  return sql`WITH inbox AS NOT MATERIALIZED (
    SELECT id, source, gallery_id, found_at, better_edition_json IS NOT NULL AS better
    ${scoped}
  )
  SELECT id, found_at, better FROM inbox AS item
  WHERE NOT EXISTS (
    SELECT 1 FROM inbox AS newer
    WHERE newer.source = item.source AND newer.gallery_id = item.gallery_id
      AND (newer.found_at, newer.id) > (item.found_at, item.id)
  )`;
}

type InboxCounts = Pick<
  WatchedGalleryFeed,
  "inboxCount" | "betterEditionCount"
>;
let inboxRevision = -1;
const inboxCounts = new Map<string, InboxCounts>();

function cachedInboxCounts(db: Db, options: FollowingFeedOptions): InboxCounts {
  const revision = topicRevision(FOLLOWING_FEED, DISCOVERIES);
  if (revision !== inboxRevision) {
    inboxRevision = revision;
    inboxCounts.clear();
  }
  const key = historyFilterKey(options);
  const cached = inboxCounts.get(key);
  if (cached) return cached;
  const counts = db.get<InboxCounts>(sql`
    SELECT count(*) AS inboxCount, coalesce(sum(better), 0) AS betterEditionCount
    FROM (${inboxWinners(options)})`);
  if (inboxCounts.size >= 256) inboxCounts.clear();
  inboxCounts.set(key, counts);
  return counts;
}

function historyWinners(options: FollowingFeedOptions): SQL {
  // Walk the chronological covering index until LIMIT distinct galleries pass.
  // The dedupe index seeks straight to each gallery's newest matching find.
  const filters = feedFilters(options);
  return sql`SELECT candidate.id, candidate.found_at
    FROM watched_search_new AS candidate INDEXED BY idx_watched_search_new_history
    WHERE candidate.id = (
      SELECT id FROM watched_search_new INDEXED BY idx_watched_search_new_dedupe
      WHERE source = candidate.source AND gallery_id = candidate.gallery_id
        ${filters ? sql`AND ${filters}` : sql``}
      ORDER BY found_at DESC, id DESC LIMIT 1
    )`;
}

function pageItems(db: Db, options: FollowingFeedOptions): WatchedNewGallery[] {
  const winners =
    options.view === "inbox" ? inboxWinners(options) : historyWinners(options);
  const ids = db
    .all<{ id: number }>(
      sql`${winners}
    ORDER BY found_at DESC, id DESC LIMIT ${options.limit ?? 100} OFFSET ${options.offset ?? 0}`
    )
    .map((row) => row.id);
  if (!ids.length) return [];
  // Fetch metadata and current labels only for the page, in one batch.
  const table = schema.watchedSearchNew,
    watch = schema.watchedSearches;
  const rows = db
    .select({
      find: table,
      current: { query: watch.query, displayName: watch.displayName },
    })
    .from(table)
    .leftJoin(watch, eq(watch.id, table.searchId))
    .where(inArray(table.id, ids))
    .all();
  const byId = new Map(
    rows.map(({ find, current }) => [
      find.id,
      feedItem(find, current ?? undefined),
    ])
  );
  return ids.map((id) => byId.get(id)).filter((item) => item !== undefined);
}

function feedWatches(db: Db): WatchedGalleryFeed["watches"] {
  const watch = schema.watchedSearches;
  const current = db
    .select({
      id: watch.id,
      query: watch.query,
      source: watch.source,
      displayName: watch.displayName,
      folderId: watch.folderId,
    })
    .from(watch)
    .all();
  const watches: WatchedGalleryFeed["watches"] = current.map((row) => ({
    id: row.id,
    query: row.query,
    source: parseDoujinSource(row.source),
    watchLabel: row.displayName ?? row.query,
    folderId: row.folderId,
    removed: false,
  }));
  for (const row of retainedWatches(db))
    watches.push({ ...row, folderId: null, removed: true });
  return watches.toSorted((a, b) => a.id - b.id);
}

export function listGalleryPage(
  options: FollowingFeedOptions = {}
): Omit<WatchedGalleryFeed, "watches"> {
  const db = getDb();
  const historyCount = cachedHistoryCount(db, options);
  const counts = cachedInboxCounts(db, options);
  return {
    items: pageItems(db, options),
    total: options.view === "inbox" ? counts.inboxCount : historyCount,
    historyCount,
    ...counts,
  };
}

export function listGalleryFeed(
  options: FollowingFeedOptions = {}
): WatchedGalleryFeed {
  return { ...listGalleryPage(options), watches: feedWatches(getDb()) };
}

export function listNewGalleries(limit = 100): WatchedNewGallery[] {
  return pageItems(getDb(), { limit });
}

/** Review is shared by every watch that discovered this provider/gallery identity. */
export function setGalleriesReviewed(
  items: { source: DoujinSource; galleryId: string }[],
  reviewed: boolean
): boolean {
  const table = schema.watchedSearchNew;
  // One existence check and one update per Doujin Provider, however many finds.
  const byProvider = new Map<DoujinSource, Set<string>>();
  for (const item of items) {
    const ids = byProvider.get(item.source) ?? new Set<string>();
    ids.add(item.galleryId);
    byProvider.set(item.source, ids);
  }
  return getDb().transaction((tx) => {
    for (const [source, ids] of byProvider) {
      const found = tx
        .select({ count: sql<number>`count(distinct ${table.galleryId})` })
        .from(table)
        .where(
          and(eq(table.source, source), inArray(table.galleryId, [...ids]))
        )
        .get();
      if (found?.count !== ids.size) return false;
    }
    const reviewedAt = reviewed ? new Date().toISOString() : null;
    for (const [source, ids] of byProvider)
      tx.update(table)
        .set({ reviewedAt })
        .where(
          and(eq(table.source, source), inArray(table.galleryId, [...ids]))
        )
        .run();
    return true;
  });
}

/**
 * One-shot migration for databases upgraded from a build without the "recently
 * added" feed: watches whose lastResultsJson was written by an older build never
 * had their finds persisted to watched_search_new. Replay those entries with
 * foundAt = the reporting finds timestamp (or legacy lastCheckedAt). Idempotent — the
 * unique index makes replays of already-persisted finds no-ops, so this is safe
 * to run on every startup; it returns how many rows were actually inserted.
 */
/**
 * Set once a replay has completed. Current builds persist every reported find to
 * watched_search_new in the same transaction as lastResultsJson, so later boots
 * have nothing to replay.
 */
const BACKFILL_DONE_KEY = "watched-new-backfill:v1";

export function backfillNewGalleries(): number {
  const db = getDb();
  if (
    db
      .select({ key: schema.keyValueStore.key })
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, BACKFILL_DONE_KEY))
      .get()
  )
    return 0;
  return db.transaction((tx) => {
    const inserted = replayLegacyLastResults(tx);
    tx.insert(schema.keyValueStore)
      .values({
        key: BACKFILL_DONE_KEY,
        valueJson: JSON.stringify({ completedAt: new Date().toISOString() }),
      })
      .onConflictDoNothing()
      .run();
    return inserted;
  });
}

function replayLegacyLastResults(db: Transaction): number {
  const rows = db
    .select({
      id: schema.watchedSearches.id,
      source: schema.watchedSearches.source,
      query: schema.watchedSearches.query,
      displayName: schema.watchedSearches.displayName,
      lastResultsJson: schema.watchedSearches.lastResultsJson,
      lastFindsAt: schema.watchedSearches.lastFindsAt,
      lastCheckedAt: schema.watchedSearches.lastCheckedAt,
    })
    .from(schema.watchedSearches)
    .where(sql`${schema.watchedSearches.lastResultsJson} IS NOT NULL`)
    .all();
  let inserted = 0;
  for (const row of rows) {
    const items = decodeLastResults(row.lastResultsJson);
    if (items.length === 0) continue;
    const foundAt =
      row.lastFindsAt ?? row.lastCheckedAt ?? new Date().toISOString();
    // Review is shared per gallery identity: one lookup per watch, not per find.
    const reviewed = new Map(
      db
        .select({
          galleryId: schema.watchedSearchNew.galleryId,
          reviewedAt: schema.watchedSearchNew.reviewedAt,
        })
        .from(schema.watchedSearchNew)
        .where(
          and(
            eq(schema.watchedSearchNew.source, row.source),
            inArray(schema.watchedSearchNew.galleryId, [
              ...new Set(items.map((item) => item.galleryId)),
            ]),
            sql`${schema.watchedSearchNew.reviewedAt} IS NOT NULL`
          )
        )
        .all()
        .map((found) => [found.galleryId, found.reviewedAt] as const)
    );
    const res = db
      .insert(schema.watchedSearchNew)
      .values(
        items.map((r) => ({
          searchId: row.id,
          source: row.source,
          query: row.query,
          watchLabel: row.displayName ?? row.query,
          galleryId: r.galleryId,
          title: r.title,
          ...(r.url ? { url: r.url } : {}),
          ...(r.coverUrl ? { coverUrl: r.coverUrl } : {}),
          ...pageCountMetadata(r.pageCount),
          reviewedAt: reviewed.get(r.galleryId) ?? null,
          foundAt,
        }))
      )
      .onConflictDoNothing()
      .run();
    inserted += res.changes;
  }
  return inserted;
}
