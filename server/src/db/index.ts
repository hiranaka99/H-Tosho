import { parseJsonRecord } from "../contracts/guards.js";
import { kavitaConnectionKey } from "../kavita/connectionKey.js";
import { pruneMetadataHistory } from "./metadataRetention.js";
import { hasPendingMigrations, migrateSchema } from "./migrations.js";
import { trackChanges } from "./revisions.js";
import { trackJobWarnings } from "./jobAttention.js";
import { writeUpgradeCopy } from "./upgradeCopy.js";
import Database from "better-sqlite3";
import {
  drizzle,
  type BetterSQLite3Database,
} from "drizzle-orm/better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import * as schema from "./schema.js";

/**
 * H-Tosho persists state in SQLite via Drizzle ORM using the
 * `better-sqlite3` driver (prebuilt binaries for Node >= 18, Docker-friendly).
 */

/**
 * Canonical directory for all persisted state.
 *
 * This is anchored to the source file location rather than `process.cwd()` so
 * that data is stored in a single, stable place no matter how or from where the
 * server is launched (e.g. `npm run dev` runs with cwd=server/ while
 * `npm start` runs from the repo root). Overridable via HTOSHO_DATA_DIR.
 */
// The module lives in <server>/<src|dist>/db/, so two levels up is the server
// package root (identical layout for source and compiled output).
export const DATA_DIR =
  process.env.HTOSHO_DATA_DIR ??
  path.join(import.meta.dirname, "..", "..", "data");

const DB_FILENAME = "htosho.db";

/** The scratch path. Writers create their own subdirectories as needed. */
export function getTmpDir(): string {
  return path.join(DATA_DIR, "tmp");
}

export type Db = BetterSQLite3Database<typeof schema>;

let db: Db | null = null;
let sqliteHandle: Database.Database | null = null;

export function isDbInTransaction(): boolean {
  return sqliteHandle?.inTransaction ?? false;
}

export function initDb(): Db {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const dbFile = path.join(DATA_DIR, DB_FILENAME);
  // Before anything below touches the file: a failed copy must leave it as it was.
  copyBeforeUpgrade(dbFile);
  const sqlite = new Database(dbFile);
  sqlite.pragma("auto_vacuum = INCREMENTAL");
  sqlite.pragma("journal_mode = WAL");
  // Standard WAL pairing: crash-safe, only a power loss may lose the last
  // transactions.
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("foreign_keys = ON");
  // Tolerate brief lock contention from concurrent readers (SSE snapshots, UI polls).
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("cache_size = -64000");
  sqlite.pragma("temp_store = MEMORY");
  sqlite.pragma("mmap_size = 268435456");
  migrateSchema(sqlite);
  trackRefreshSchedule(sqlite);
  pruneOldData(sqlite);
  sqlite.pragma("optimize = 0x10002");
  trackChanges(sqlite);
  trackJobWarnings(sqlite);
  sqliteHandle = sqlite;
  db = drizzle(sqlite, { schema });
  return db;
}

/**
 * Open the database for a command run beside the server, without creating,
 * upgrading or pruning anything; getDb() returns it from then on.
 * An "outdated" database, which only a server start upgrades, stays closed.
 */
export function openDbAsIs(): "open" | "missing" | "outdated" {
  const dbFile = path.join(DATA_DIR, DB_FILENAME);
  if (!fs.existsSync(dbFile)) return "missing";
  const sqlite = new Database(dbFile, { fileMustExist: true });
  if (hasPendingMigrations(sqlite)) {
    sqlite.close();
    return "outdated";
  }
  sqliteHandle = sqlite;
  db = drizzle(sqlite, { schema });
  return "open";
}

/** Copy an existing database that is about to be migrated. Throws when it can't. */
function copyBeforeUpgrade(dbFile: string): void {
  if (!fs.existsSync(dbFile)) return;
  const sqlite = new Database(dbFile);
  try {
    // A first start that was cut short can leave a file without any tables.
    const hasData = sqlite
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name <> 'schema_migrations'"
      )
      .get();
    if (hasData && hasPendingMigrations(sqlite))
      writeUpgradeCopy(sqlite, DATA_DIR);
  } finally {
    sqlite.close();
  }
}

/**
 * Apply the retention windows to the open database. initDb runs this at boot;
 * long-lived processes also call it periodically (see startDatabaseMaintenance).
 */
export function pruneDatabase(): void {
  getDb();
  if (sqliteHandle?.open) pruneOldData(sqliteHandle);
}

const PRUNE_INTERVAL_MS = 86_400_000;
/**
 * Daily maintenance for servers that stay up for weeks: the retention sweep,
 * then `alsoDaily`, the pruning of modules that own their tables (this module
 * cannot import them), which may wait on library storage, then the space both
 * freed is reclaimed. A failure of either is reported here. Returns a stop
 * function.
 */
export function startDatabaseMaintenance(
  alsoDaily: () => void | Promise<void> = () => {},
  intervalMs = PRUNE_INTERVAL_MS
): () => void {
  const sweep = async (): Promise<void> => {
    try {
      pruneDatabase();
      await alsoDaily();
      if (sqliteHandle?.open) {
        sqliteHandle.pragma("incremental_vacuum(500)");
        sqliteHandle.pragma("wal_checkpoint(PASSIVE)");
        sqliteHandle.pragma("optimize");
      }
    } catch (error) {
      console.warn("[h-tosho] database retention sweep failed:", error);
    }
  };
  const timer = setInterval(() => void sweep(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Close the SQLite handle (flushing WAL state). A later getDb() reopens it. */
export function closeDb(): void {
  const handle = sqliteHandle;
  sqliteHandle = null;
  db = null;
  if (handle?.open) {
    try {
      handle.pragma("optimize");
    } catch {
      /* ignore */
    }
    handle.close();
  }
}
/**
 * A refresh interval can exceed the Task retention window. Keep its timestamp
 * when history is pruned or cleared, including on the first startup after an
 * upgrade. Server switches remove the old server's Tasks before changing the
 * saved connection, so each timestamp stays with its own server.
 */
function trackRefreshSchedule(sqlite: Database.Database): void {
  sqlite.function("htosho_connection_key", (json: unknown) => {
    const baseUrl = typeof json === "string" && parseJsonRecord(json)?.baseUrl;
    return typeof baseUrl === "string" ? kavitaConnectionKey(baseUrl) : "";
  });
  sqlite.exec(`CREATE TEMP TRIGGER remember_match_refresh
    BEFORE DELETE ON main.jobs WHEN OLD.type = 'refresh-matched'
    BEGIN
      INSERT INTO match_refresh_schedule (connection_key, last_created_at)
      VALUES (htosho_connection_key((SELECT value_json FROM key_value_store WHERE key = 'kavita')), OLD.created_at)
      ON CONFLICT(connection_key) DO UPDATE SET last_created_at = excluded.last_created_at
      WHERE excluded.last_created_at > last_created_at;
    END`);
}

/** Retention windows for finished work so the database does not grow unbounded. */
const JOB_RETENTION_DAYS = 30;
const HISTORY_RETENTION_DAYS = 90;
/** Saved series search metadata not read from Kavita for this long (series gone or library unused). */
const SERIES_SEARCH_METADATA_RETENTION_DAYS = 30;

const cutoff = (days: number): string =>
  new Date(Date.now() - days * 86_400_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");

/**
 * Delete finished jobs (and their logs) older than JOB_RETENTION_DAYS, sync
 * history older than HISTORY_RETENTION_DAYS of series without a match (an
 * unmatch needs to know what its match wrote), saved series search metadata
 * not read for SERIES_SEARCH_METADATA_RETENTION_DAYS, and expired sessions. Runs at process start and daily
 * thereafter; the tables are small and indexed, so this is cheap. Cutoffs use SQLite's own
 * timestamp format ('YYYY-MM-DD HH:MM:SS') for consistent lexicographic
 * comparison against both default-generated and app-written timestamps.
 */
function pruneOldData(sqlite: Database.Database): void {
  const jobCutoff = cutoff(JOB_RETENTION_DAYS);
  const historyCutoff = cutoff(HISTORY_RETENTION_DAYS);
  sqlite.transaction(() => {
    const expired = `status IN ('completed','failed','cancelled') AND finished_at < ?`;
    for (const table of ["job_logs", "task_matches"])
      sqlite
        .prepare(
          `DELETE FROM ${table} WHERE job_id IN (SELECT id FROM jobs WHERE ${expired})`
        )
        .run(jobCutoff);
    sqlite.prepare(`DELETE FROM jobs WHERE ${expired}`).run(jobCutoff);
    sqlite
      .prepare(
        `DELETE FROM sync_history WHERE created_at < ?
          AND kavita_series_id NOT IN (
            SELECT kavita_series_id FROM series_matches WHERE provider_id IS NOT NULL)`
      )
      .run(historyCutoff);
    // read_at is epoch milliseconds.
    sqlite
      .prepare(`DELETE FROM series_search_metadata WHERE read_at < ?`)
      .run(Date.now() - SERIES_SEARCH_METADATA_RETENTION_DAYS * 86_400_000);
    sqlite
      .prepare(`DELETE FROM auth_sessions WHERE expires_at <= ?`)
      .run(Date.now());
  })();
  pruneMetadataHistory(sqlite);
}

export function getDb(): Db {
  if (!db) return initDb();
  return db;
}

export { schema };
