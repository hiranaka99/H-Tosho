import type Database from "better-sqlite3";
import { getTableName, SQL } from "drizzle-orm";
import { getTableConfig, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import * as schema from "./schema.js";
import { registerWarningCheck } from "./jobAttention.js";
import {
  migrateDownloadQueueColumns,
  migrateWatchedSearchColumns,
  migrateWatchedSearchNewColumns,
  migrateSeriesMatchColumns,
  migrateRecommendationHistoryColumns,
} from "./legacyColumns.js";
import { addColumnIfMissing, tableColumns } from "./tableInfo.js";
import { seedUpgradeBaselines } from "./upgradeBaselines.js";
import { isMetadataSnapshot } from "../contracts/metadataHistory.js";
import { changedMetadataFields } from "../contracts/metadataRestore.js";
import {
  hasFields,
  isPositiveId,
  isRecord,
  parseJson,
  parseJsonRecord,
  rowOf,
  rowsOf,
  type Fields,
} from "../contracts/guards.js";

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
const dialect = new SQLiteSyncDialect();
const tables = Object.values(schema).map((table) => getTableConfig(table));

/** Bootstrap uses the ORM's actual column definitions, including defaults and indexes. */
export function createSchemaTables(sqlite: Database.Database): void {
  for (const table of tables) {
    if (
      table.checks.length ||
      table.primaryKeys.length ||
      table.uniqueConstraints.length
    )
      throw new Error(
        `Table ${table.name} requires explicit bootstrap constraint support`
      );
    const columns = table.columns.map((column) => {
      const parts = [quote(column.name), column.getSQLType()];
      if (column.primary) parts.push("PRIMARY KEY");
      if ("autoIncrement" in column && column.autoIncrement)
        parts.push("AUTOINCREMENT");
      if (column.notNull) parts.push("NOT NULL");
      if (column.isUnique) parts.push("UNIQUE");
      if (column.default !== undefined) {
        const value: unknown = column.default;
        const literal =
          value instanceof SQL
            ? dialect.sqlToQuery(value.inlineParams()).sql
            : typeof value === "string"
              ? `'${value.replace(/'/g, "''")}'`
              : typeof value === "boolean"
                ? String(Number(value))
                : typeof value === "number" || typeof value === "bigint"
                  ? String(value)
                  : value === null
                    ? "NULL"
                    : (JSON.stringify(value) ?? "");
        if (literal) parts.push("DEFAULT", literal);
      }
      return parts.join(" ");
    });
    const foreignKeys = table.foreignKeys.map((foreignKey) => {
      const reference = foreignKey.reference();
      const list = (cols: { name: string }[]) =>
        cols.map((column) => quote(column.name)).join(", ");
      const actions = [
        foreignKey.onDelete && `ON DELETE ${foreignKey.onDelete.toUpperCase()}`,
        foreignKey.onUpdate && `ON UPDATE ${foreignKey.onUpdate.toUpperCase()}`,
      ].filter(Boolean);
      return [
        `FOREIGN KEY (${list(reference.columns)})`,
        `REFERENCES ${quote(getTableName(reference.foreignTable))} (${list(reference.foreignColumns)})`,
        ...actions,
      ].join(" ");
    });
    sqlite.exec(
      `CREATE TABLE IF NOT EXISTS ${quote(table.name)} (${[...columns, ...foreignKeys].join(", ")})`
    );
  }
}

function createIndexes(sqlite: Database.Database, following = false): void {
  // Earlier migrations can run before a later migration creates a newer table
  // or column in `schema.ts`. Skip indexes whose target table/column does not
  // exist yet; the migration that introduces them calls `createIndexes` again.
  const existingTables = new Set(
    rowsOf(
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all(),
      { name: "string" }
    ).map((row) => row.name)
  );
  for (const table of tables) {
    if (!existingTables.has(table.name)) continue;
    const existingColumns = tableColumns(sqlite, table.name);
    for (const index of table.indexes) {
      // Legacy watch rows must be reconciled and extended before F1 indexes exist.
      if (
        !following &&
        (index.config.name === "idx_watched_searches_source_query" ||
          index.config.name === "idx_watched_searches_due")
      )
        continue;
      if (
        index.config.columns.some(
          (column) =>
            !(column instanceof SQL) && !existingColumns.has(column.name)
        )
      )
        continue;
      // SQL terms are plain column terms with a sort order (`"priority" DESC`);
      // a WHERE clause makes a partial index. Both are written as raw SQL in the schema.
      const columns = index.config.columns.map((column) =>
        column instanceof SQL
          ? dialect.sqlToQuery(column.inlineParams()).sql
          : quote(column.name)
      );
      const where = index.config.where
        ? ` WHERE ${dialect.sqlToQuery(index.config.where.inlineParams()).sql}`
        : "";
      sqlite.exec(
        `CREATE ${index.config.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${quote(index.config.name)} ON ${quote(table.name)} (${columns.join(", ")})${where}`
      );
    }
  }
}

function backfillHistoryChanges(sqlite: Database.Database): void {
  addColumnIfMissing(
    sqlite,
    "metadata_operations",
    "changed_fields_json",
    "TEXT NOT NULL DEFAULT '[]'"
  );
  // Keep only one pair of snapshots in memory during the upgrade.
  const next =
    sqlite.prepare(`SELECT sequence, before_json, after_json FROM metadata_operations
    WHERE sequence > ? AND after_json IS NOT NULL ORDER BY sequence LIMIT 1`);
  const update = sqlite.prepare(
    "UPDATE metadata_operations SET changed_fields_json = ? WHERE sequence = ?"
  );
  let sequence = 0;
  for (;;) {
    const row = rowOf(next.get(sequence), {
      sequence: "number",
      before_json: "string",
      after_json: "string",
    });
    if (!row) break;
    sequence = row.sequence;
    const before = parseJson(row.before_json),
      after = parseJson(row.after_json);
    if (!isMetadataSnapshot(before) || !isMetadataSnapshot(after)) continue;
    const fields = changedMetadataFields(before, after);
    if (fields.length) update.run(JSON.stringify(fields), sequence);
  }
}

/** Every migration, numbered by its position. Building the list runs none of them. */
function schemaMigrations(sqlite: Database.Database): (() => void)[] {
  // Capture this before migration 1 creates the store on a fresh install.
  const existingInstall = tableColumns(sqlite, "key_value_store").size > 0;
  return [
    () => {
      createSchemaTables(sqlite);
      migrateDownloadQueueColumns(sqlite);
      migrateWatchedSearchColumns(sqlite);
      migrateWatchedSearchNewColumns(sqlite);
      migrateSeriesMatchColumns(sqlite);
      migrateRecommendationHistoryColumns(sqlite);
      createIndexes(sqlite);
      sqlite.exec(`INSERT OR IGNORE INTO owned_galleries (source, gallery_id)
        SELECT source, gallery_id FROM gallery_tags UNION SELECT source, gallery_id FROM download_queue WHERE status = 'completed'`);
      sqlite.exec("DROP TABLE IF EXISTS mangadex_catalog");
    },
    () => {
      const add = (table: string, column: string, definition: string) =>
        addColumnIfMissing(sqlite, table, column, definition);
      add("jobs", "state_json", "TEXT NOT NULL DEFAULT '{}'");
      add("jobs", "error_code", "TEXT");
      for (const [column, definition] of [
        ["phase", "TEXT"],
        ["error_code", "TEXT"],
        ["retry_at", "TEXT"],
        ["retry_count", "INTEGER NOT NULL DEFAULT 0"],
        ["attempt", "INTEGER NOT NULL DEFAULT 0"],
        ["revision", "INTEGER NOT NULL DEFAULT 0"],
      ])
        add("download_queue", column, definition);
      sqlite.exec(
        "UPDATE download_queue SET error_code = 'cancelled' WHERE status = 'failed' AND error_message = 'Cancelled by user'"
      );
      splitLegacyJobState(sqlite);
    },
    () => {
      createSchemaTables(sqlite);
      createIndexes(sqlite);
    },
    () => {
      createSchemaTables(sqlite);
      createIndexes(sqlite);
    },
    () => {
      createSchemaTables(sqlite);
      createIndexes(sqlite);
    },
    () => {
      if (
        !tableColumns(sqlite, "metadata_operations").has(
          "restored_from_operation_id"
        )
      )
        sqlite.exec(
          "ALTER TABLE metadata_operations ADD COLUMN restored_from_operation_id TEXT"
        );
      createSchemaTables(sqlite);
      createIndexes(sqlite);
    },
    () => {
      for (const table of [
        "metadata_restore_previews",
        "metadata_restore_plans",
      ]) {
        if (!tableColumns(sqlite, table).has("archives_json"))
          sqlite.exec(
            `ALTER TABLE ${quote(table)} ADD COLUMN archives_json TEXT NOT NULL DEFAULT '[]'`
          );
      }
    },
    () => {
      createSchemaTables(sqlite);
      createIndexes(sqlite);
    },
    () => {
      createSchemaTables(sqlite);
      createIndexes(sqlite);
    },
    () => {
      createSchemaTables(sqlite);
      migrateFollowing(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      sqlite.exec(`
        DELETE FROM job_logs WHERE job_id IN (SELECT id FROM jobs WHERE type = 'scan-library-gaps');
        DELETE FROM jobs WHERE type = 'scan-library-gaps';
        DROP TABLE IF EXISTS series_gap_reports;
        DROP TABLE IF EXISTS series_gap_preferences;
        DROP TABLE IF EXISTS series_gap_ignores;
        DROP TABLE IF EXISTS gap_inventory_state;
      `);
    },
    () => {
      if (!tableColumns(sqlite, "watched_searches").has("notification_mode"))
        sqlite.exec(
          "ALTER TABLE watched_searches ADD COLUMN notification_mode TEXT NOT NULL DEFAULT 'immediate'"
        );
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
      // Intentionally no historic discovery -> outbox replay.
    },
    () => {
      const add = (table: string, column: string, definition: string) =>
        addColumnIfMissing(sqlite, table, column, definition);
      for (const table of [
        "metadata_restore_previews",
        "metadata_restore_plans",
      ])
        add(table, "covers_json", "TEXT NOT NULL DEFAULT '[]'");
      add("metadata_series_covers", "after_evidence_json", "TEXT");
      add("metadata_series_covers", "requested_lock", "INTEGER");
      add(
        "metadata_series_covers",
        "write_acknowledged",
        "INTEGER NOT NULL DEFAULT 0"
      );
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => retireFollowingDelivery(sqlite),
    () => {
      // Freeze a queued gallery's canonical origin so a Settings/site change
      // never rewrites where an in-flight or resumed task resolves from.
      if (!tableColumns(sqlite, "download_queue").has("source_url")) {
        sqlite.exec("ALTER TABLE download_queue ADD COLUMN source_url TEXT");
      }
      createSchemaTables(sqlite);
    },
    () => {
      // Persist parodies/characters/groups on gallery_tags and dismissed
      // gallery metadata so recommendations can learn from parodies and dismissals.
      const add = (table: string, column: string, definition: string) =>
        addColumnIfMissing(sqlite, table, column, definition);
      add("gallery_tags", "parodies_json", "TEXT NOT NULL DEFAULT '[]'");
      add("gallery_tags", "characters_json", "TEXT NOT NULL DEFAULT '[]'");
      add("gallery_tags", "groups_json", "TEXT NOT NULL DEFAULT '[]'");
      add("dismissed_galleries", "title", "TEXT");
      add("dismissed_galleries", "artists_json", "TEXT NOT NULL DEFAULT '[]'");
      add("dismissed_galleries", "tags_json", "TEXT NOT NULL DEFAULT '[]'");
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      // Performance indexes for hot queries and retention sweeps.
      createIndexes(sqlite, true);
    },
    () => {
      // The claim index gains `priority DESC, id` so claimNext needs no temp
      // sort; IF NOT EXISTS cannot redefine an index, so rebuild it.
      sqlite.exec("DROP INDEX IF EXISTS idx_download_queue_claim");
      createIndexes(sqlite, true);
    },
    () => {
      // Scheduled refreshes of matched series, and better-edition context on Following finds.
      if (
        !tableColumns(sqlite, "watched_search_new").has("better_edition_json")
      )
        sqlite.exec(
          "ALTER TABLE watched_search_new ADD COLUMN better_edition_json TEXT"
        );
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      sqlite.exec(`
        DROP INDEX IF EXISTS idx_watched_search_new_found;
        DROP INDEX IF EXISTS idx_watched_search_new_gallery;
        DROP INDEX IF EXISTS idx_watched_search_new_dedupe;
        DROP INDEX IF EXISTS idx_download_queue_status_id;
        DROP INDEX IF EXISTS idx_jobs_finished_at;
      `);
      createIndexes(sqlite, true);
    },
    () => {
      // 21: saved Kavita series search metadata (library artists and tags).
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      // 22: download history thumbnails, removed with their download row by
      // `ON DELETE CASCADE`. Existing downloads get none (no backfill).
      createSchemaTables(sqlite);
    },
    () => {
      // 23: Tasks dismissed from Needs attention. Existing rows stay NULL, so
      // tasks already flagged keep needing attention until the user dismisses them.
      if (!tableColumns(sqlite, "jobs").has("dismissed_at"))
        sqlite.exec("ALTER TABLE jobs ADD COLUMN dismissed_at TEXT");
    },
    () => {
      // 24: per-series plain-title choice (a provider title applied without its Edition Label).
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      // 25: the Better Editions a Better Edition Search found, per Kavita server address.
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      // 26: what a Better Edition Search has searched, so a repeated search skips it.
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      // 27: each watch keeps its seen count, so listing watches never counts seen rows.
      if (!tableColumns(sqlite, "watched_searches").has("seen_count"))
        sqlite.exec(
          "ALTER TABLE watched_searches ADD COLUMN seen_count INTEGER NOT NULL DEFAULT 0"
        );
      sqlite.exec(`UPDATE watched_searches SET seen_count =
        (SELECT count(*) FROM watched_search_seen WHERE search_id = watched_searches.id)`);
    },
    () => {
      // 28: genres and web links on saved Kavita series search metadata, so
      // recommendation taste signals can start from it. Existing rows stay NULL
      // and are read from Kavita again.
      addColumnIfMissing(
        sqlite,
        "series_search_metadata",
        "genres_json",
        "TEXT"
      );
      addColumnIfMissing(sqlite, "series_search_metadata", "web_links", "TEXT");
    },
    () => {
      // 29: indexes for listing Better Edition finds and reading the search memory.
      createIndexes(sqlite, true);
    },
    () => {
      // 30: chronological Following History and unreviewed finds by watch.
      createIndexes(sqlite, true);
    },
    () => {
      // 31: match the per-series ordering of both history and retention.
      sqlite.exec("DROP INDEX IF EXISTS idx_metadata_operations_series");
      createIndexes(sqlite, true);
      backfillHistoryChanges(sqlite);
    },
    () => {
      // 32: classify retained results once, including dismissed Tasks that
      // can later be restored. SQLite streams one result at a time.
      addColumnIfMissing(
        sqlite,
        "jobs",
        "has_warnings",
        "INTEGER NOT NULL DEFAULT 0"
      );
      registerWarningCheck(sqlite);
      sqlite.exec(`UPDATE jobs SET has_warnings = 1
        WHERE status = 'completed' AND result_json IS NOT NULL
          AND htosho_has_warnings(result_json)`);
      createIndexes(sqlite, true);
    },
    () => {
      // 33: file stamps for archives without comparable ComicInfo metadata.
      createSchemaTables(sqlite);
    },
    () => {
      // 34: each Better Edition view has its own partial index in display order.
      sqlite.exec("DROP INDEX IF EXISTS idx_better_edition_finds_listing");
      createIndexes(sqlite, true);
    },
    () => {
      // 35: the series each library already held when a scan first saw it.
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
      seedUpgradeBaselines(sqlite);
    },
    () => {
      // 36: sessions outlive a restart.
      createSchemaTables(sqlite);
    },
    () => {
      // 37: new installs start with English titles, existing ones keep theirs.
      keepProviderTitles(sqlite);
    },
    () => {
      // 38: an install that already has an account keeps the doujinshi
      // features; a new one asks once its account is created.
      keepDoujinFeatures(sqlite);
    },
    () => {
      // 39: only a new install waits for Home before its first report.
      if (existingInstall) keepUsageReporting(sqlite);
    },
    () => {
      // 40: Applied matches for undo previews. Do not offer pre-upgrade runs.
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      // 41: Per-library title language override (NULL follows the global setting).
      addColumnIfMissing(sqlite, "library_overrides", "title_language", "TEXT");
    },
    () => {
      // 42: existing libraries continue to follow Kavita's type.
      addColumnIfMissing(
        sqlite,
        "library_overrides",
        "content_type",
        "TEXT NOT NULL DEFAULT 'automatic'"
      );
    },
    () => {
      // 43: preserve the identification a matching Task replaced.
      addColumnIfMissing(sqlite, "metadata_operations", "match_undo", "TEXT");
      addColumnIfMissing(
        sqlite,
        "metadata_operations",
        "match_before_json",
        "TEXT"
      );
      addColumnIfMissing(
        sqlite,
        "metadata_operations",
        "match_after_json",
        "TEXT"
      );
    },
    () => {
      // 44: why a pick was dismissed. Earlier dismissals may mean either
      // "already have it" or "not interested", so they stay NULL.
      addColumnIfMissing(sqlite, "dismissed_galleries", "reason", "TEXT");
    },
    () => {
      // 45: links from a Doujin Provider gallery to a local .cbz archive.
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      // 46: the matching rule each Better Edition Search record was made with.
      // Earlier records stay NULL, so the next search covers their copies again.
      addColumnIfMissing(
        sqlite,
        "better_edition_searched",
        "rule_version",
        "INTEGER"
      );
    },
    () => {
      // 47: fingerprints of compared images, kept between Better Edition Searches.
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
    () => {
      // 48: the typical page size of a stored find. Earlier finds have none
      // until a search sees them again.
      addColumnIfMissing(
        sqlite,
        "better_edition_finds",
        "page_width",
        "INTEGER"
      );
      addColumnIfMissing(
        sqlite,
        "better_edition_finds",
        "page_height",
        "INTEGER"
      );
      // The same for the archives whose fingerprints are kept.
      addColumnIfMissing(sqlite, "image_fingerprints", "page_width", "INTEGER");
      addColumnIfMissing(
        sqlite,
        "image_fingerprints",
        "page_height",
        "INTEGER"
      );
    },
    () => {
      // 49: a stored find's alternate title, which may be all it shares with
      // the copy it improves on. Earlier finds have none until a search sees
      // them again.
      addColumnIfMissing(sqlite, "better_edition_finds", "title_alt", "TEXT");
    },
    () => {
      // 50: the uncensored copies whose images showed a stored find's work.
      // Earlier finds have none until a search sees them again.
      addColumnIfMissing(
        sqlite,
        "better_edition_finds",
        "owned_uncensored_json",
        "TEXT"
      );
    },
    () => {
      // 51: the editions that tags cut off from earlier downloads stated.
      createSchemaTables(sqlite);
      createIndexes(sqlite, true);
    },
  ];
}

export function keepUsageReporting(sqlite: Database.Database): void {
  sqlite.exec(`INSERT OR IGNORE INTO key_value_store (key, value_json)
    SELECT 'usageNotice', CASE WHEN EXISTS (
      SELECT 1 FROM key_value_store WHERE key = 'sendUsageData' AND value_json = 'false'
    ) THEN '"dismissed"' ELSE '"ready"' END`);
}

/** Whether `migrateSchema` would change the database. Reads only. */
export function hasPendingMigrations(sqlite: Database.Database): boolean {
  if (tableColumns(sqlite, "schema_migrations").size === 0) return true;
  const applied = new Set(
    rowsOf(sqlite.prepare("SELECT version FROM schema_migrations").all(), {
      version: "number",
    }).map((row) => row.version)
  );
  return schemaMigrations(sqlite).some((_, index) => !applied.has(index + 1));
}

/**
 * Run the pending migrations. They commit together, so an upgrade that fails
 * leaves the database as it was: the older version can still open it, and the
 * next attempt copies the same data again (see upgradeCopy.ts).
 */
export function migrateSchema(sqlite: Database.Database): void {
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (current_timestamp))"
  );
  sqlite.transaction(() => {
    for (const [index, migration] of schemaMigrations(sqlite).entries()) {
      const version = index + 1;
      if (
        sqlite
          .prepare("SELECT version FROM schema_migrations WHERE version = ?")
          .get(version)
      )
        continue;
      migration();
      sqlite
        .prepare("INSERT INTO schema_migrations (version) VALUES (?)")
        .run(version);
    }
  })();
}

/** Remove the retired delivery queue without deleting discoveries, Tasks, logs or Discord credentials. */
function retireFollowingDelivery(sqlite: Database.Database): void {
  if (
    !tableColumns(sqlite, "watched_search_new").has("notification_attempted_at")
  ) {
    sqlite.exec(
      "ALTER TABLE watched_search_new ADD COLUMN notification_attempted_at TEXT"
    );
  }
  // Historical finds, including unsent digest backlog, must never be replayed.
  sqlite.exec(
    "UPDATE watched_search_new SET notification_attempted_at = found_at WHERE notification_attempted_at IS NULL"
  );
  sqlite.exec(
    "UPDATE watched_searches SET notification_mode = 'immediate', revision = revision + 1 WHERE notification_mode = 'digest'"
  );
  const stored = rowOf(
    sqlite
      .prepare(
        "SELECT value_json FROM key_value_store WHERE key = 'notifications'"
      )
      .get(),
    { value_json: "string" }
  );
  // Malformed historical JSON is kept verbatim.
  const settings = parseJsonRecord(stored?.value_json);
  if (settings) {
    delete settings.digest;
    sqlite
      .prepare(
        "UPDATE key_value_store SET value_json = ? WHERE key = 'notifications'"
      )
      .run(JSON.stringify(settings));
  }
  const exists = (table: string) =>
    Boolean(
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
        )
        .get(table)
    );
  const summaries = new Map<number, Record<string, number>>();
  const add = (jobId: number, status: string) => {
    const summary = summaries.get(jobId) ?? {
      pending: 0,
      dispatching: 0,
      delivered: 0,
      disabled: 0,
      suppressed: 0,
      failed: 0,
      unknown: 0,
    };
    if (!Object.hasOwn(summary, status)) return;
    summary[status]++;
    summaries.set(jobId, summary);
  };
  if (exists("following_deliveries")) {
    const deliveries = rowsOf(
      sqlite
        .prepare("SELECT status, payload_json FROM following_deliveries")
        .all(),
      { status: "string", payload_json: "string" }
    );
    for (const delivery of deliveries) {
      // Invalid delivery payloads must not damage readable Task history.
      const members = parseJson(delivery.payload_json);
      if (!Array.isArray(members)) continue;
      const ids = new Set(
        members.flatMap((member: unknown) =>
          isRecord(member) && Array.isArray(member.originJobIds)
            ? member.originJobIds.filter(isPositiveId)
            : []
        )
      );
      for (const id of ids) add(id, delivery.status);
    }
  }
  if (exists("following_events") && exists("following_contributions")) {
    const waiting = rowsOf(
      sqlite
        .prepare(
          `SELECT DISTINCT e.id, c.origin_job_id FROM following_events e JOIN following_contributions c ON c.event_id = e.id
      WHERE e.delivery_id IS NULL AND e.status = 'pending' AND c.origin_job_id IS NOT NULL`
        )
        .all(),
      { origin_job_id: "number" }
    );
    for (const row of waiting) add(row.origin_job_id, "pending");
  }
  for (const [id, summary] of summaries) {
    const job = rowOf(
      sqlite
        .prepare(
          "SELECT result_json FROM jobs WHERE id = ? AND type = 'check-watched-searches'"
        )
        .get(id),
      { result_json: "string | null" }
    );
    if (!job) continue;
    const result = parseJsonRecord(job.result_json ?? "{}");
    if (result) {
      result.notificationDeliveryHistory = summary;
      sqlite
        .prepare("UPDATE jobs SET result_json = ? WHERE id = ?")
        .run(JSON.stringify(result), id);
    }
  }
  for (const table of [
    "following_delivery_approvals",
    "following_deliveries",
    "following_contributions",
    "following_events",
  ]) {
    sqlite.exec(`DROP TABLE IF EXISTS ${quote(table)}`);
  }
}

/** Migration 10: retain history while consolidating old non-unique watch identities. */
function migrateFollowing(sqlite: Database.Database): void {
  const add = (table: string, column: string, definition: string) =>
    addColumnIfMissing(sqlite, table, column, definition);
  for (const [column, definition] of [
    ["display_name", "TEXT"],
    ["folder_id", "INTEGER"],
    ["paused_at", "TEXT"],
    ["interval_minutes", "INTEGER"],
    ["revision", "INTEGER NOT NULL DEFAULT 0"],
    ["next_check_at", "TEXT"],
    ["last_failed_at", "TEXT"],
  ])
    add("watched_searches", column, definition);
  add("watched_search_new", "watch_label", "TEXT NOT NULL DEFAULT ''");
  sqlite.exec(`UPDATE watched_searches SET last_failed_at = last_attempted_at WHERE last_error IS NOT NULL AND last_failed_at IS NULL;
    UPDATE watched_search_new SET watch_label = COALESCE(
      (SELECT COALESCE(NULLIF(display_name, ''), query) FROM watched_searches WHERE id = search_id), query)
      WHERE watch_label = ''`);

  const watches = rowsOf(
    sqlite.prepare("SELECT * FROM watched_searches ORDER BY id").all(),
    {
      id: "number",
      source: "string",
      query: "string",
      display_name: "string | null",
      last_checked_at: "string | null",
      last_result_count: "number | null",
      last_results_json: "string | null",
      last_new_count: "number | null",
      last_finds_at: "string | null",
      last_attempted_at: "string | null",
      last_failed_at: "string | null",
      last_error: "string | null",
    }
  );
  type Watch = (typeof watches)[number];
  const groups = new Map<string, Watch[]>();
  for (const watch of watches) {
    const key = JSON.stringify([watch.source, watch.query]);
    const group = groups.get(key);
    if (group) group.push(watch);
    else groups.set(key, [watch]);
  }
  const replay = sqlite.prepare(`INSERT INTO watched_search_new
    (search_id, source, query, watch_label, gallery_id, title, url, cover_url, page_count, found_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(search_id, source, gallery_id) DO UPDATE SET
      url = COALESCE(watched_search_new.url, excluded.url),
      cover_url = COALESCE(watched_search_new.cover_url, excluded.cover_url),
      page_count = COALESCE(watched_search_new.page_count, excluded.page_count)`);
  const unionSeen =
    sqlite.prepare(`INSERT INTO watched_search_seen (search_id, source, gallery_id, first_seen_at)
    SELECT ?, source, gallery_id, first_seen_at FROM watched_search_seen WHERE search_id = ?
    ON CONFLICT(search_id, source, gallery_id) DO UPDATE SET first_seen_at = MIN(watched_search_seen.first_seen_at, excluded.first_seen_at)`);
  const FIND_ROW = {
    id: "number",
    search_id: "number",
    source: "string",
    gallery_id: "string",
    title: "string",
    url: "string | null",
    cover_url: "string | null",
    page_count: "number | null",
    artists_json: "string",
    language: "string | null",
    reviewed_at: "string | null",
    found_at: "string",
  } as const;
  type Find = Fields<typeof FIND_ROW>;
  const mergeFind =
    sqlite.prepare(`UPDATE watched_search_new SET search_id = ?, watch_label = ?, title = ?,
    url = ?, cover_url = ?, page_count = ?, artists_json = ?, language = ?, reviewed_at = ?, found_at = ? WHERE id = ?`);
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const canonical = group[0];
    const label =
      canonical.display_name ||
      group.find((watch) => watch.display_name)?.display_name ||
      canonical.query;
    // Older builds may only have the retained last-results JSON. Replay every
    // duplicate before deleting it, not merely the canonical row's latest finds.
    for (const watch of group) {
      try {
        const items: unknown = JSON.parse(watch.last_results_json ?? "[]");
        if (Array.isArray(items))
          for (const item of items) {
            if (!isRecord(item)) continue;
            const r = item;
            if (typeof r.galleryId !== "string" || typeof r.title !== "string")
              continue;
            replay.run(
              watch.id,
              watch.source,
              watch.query,
              label,
              r.galleryId,
              r.title,
              typeof r.url === "string" ? r.url : null,
              typeof r.coverUrl === "string" ? r.coverUrl : null,
              typeof r.pageCount === "number" &&
                Number.isSafeInteger(r.pageCount) &&
                r.pageCount > 0
                ? r.pageCount
                : null,
              watch.last_finds_at ??
                watch.last_checked_at ??
                "1970-01-01T00:00:00.000Z"
            );
          }
      } catch {
        /* Malformed legacy JSON remains on the surviving watch when available. */
      }
      if (watch.id !== canonical.id) unionSeen.run(canonical.id, watch.id);
    }
    const ids = group.map((watch) => watch.id);
    const finds = rowsOf(
      sqlite
        .prepare(
          `SELECT * FROM watched_search_new WHERE search_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`
        )
        .all(...ids),
      FIND_ROW
    );
    const galleries = new Map<string, Find[]>();
    for (const find of finds) {
      const key = JSON.stringify([find.source, find.gallery_id]);
      const rows = galleries.get(key);
      if (rows) rows.push(find);
      else galleries.set(key, [find]);
    }
    for (const rows of galleries.values()) {
      const survivor = rows[0];
      const newest = [...rows].toSorted(
        (a, b) => b.found_at.localeCompare(a.found_at) || b.id - a.id
      );
      const known = <K extends keyof Find>(
        key: K,
        usable: (value: Find[K]) => boolean
      ): Find[K] | null =>
        newest.find((row) => usable(row[key]))?.[key] ?? null;
      const artists = new Set<string>();
      for (const row of rows) {
        try {
          const values: unknown = JSON.parse(row.artists_json);
          if (Array.isArray(values))
            for (const artist of values)
              if (typeof artist === "string") artists.add(artist);
        } catch {
          /* Other collision rows can still supply valid metadata. */
        }
      }
      for (const row of rows.slice(1))
        sqlite
          .prepare("DELETE FROM watched_search_new WHERE id = ?")
          .run(row.id);
      mergeFind.run(
        canonical.id,
        label,
        known("title", (value) => !!value && value !== survivor.gallery_id) ??
          survivor.title,
        known("url", (value) => !!value),
        known("cover_url", (value) => !!value),
        known("page_count", (value) => value !== null && value > 0),
        JSON.stringify([...artists]),
        known("language", (value) => !!value),
        known("reviewed_at", (value) => !!value),
        newest[0].found_at,
        survivor.id
      );
    }
    const latest = (
      key:
        | "last_checked_at"
        | "last_finds_at"
        | "last_attempted_at"
        | "last_failed_at"
    ) =>
      [...group].toSorted(
        (a, b) => (b[key] ?? "").localeCompare(a[key] ?? "") || a.id - b.id
      )[0];
    const checked = latest("last_checked_at"),
      findsWatch = latest("last_finds_at"),
      attempted = latest("last_attempted_at"),
      failed = latest("last_failed_at");
    sqlite
      .prepare(
        `UPDATE watched_searches SET display_name = ?, last_checked_at = ?, last_result_count = ?,
      last_results_json = ?, last_new_count = ?, last_finds_at = ?, last_attempted_at = ?, last_failed_at = ?, last_error = ? WHERE id = ?`
      )
      .run(
        label === canonical.query ? null : label,
        checked.last_checked_at,
        checked.last_result_count,
        findsWatch.last_results_json ?? checked.last_results_json,
        checked.last_new_count,
        findsWatch.last_finds_at,
        attempted.last_attempted_at,
        failed.last_failed_at,
        attempted.last_error,
        canonical.id
      );
    for (const watch of group.slice(1)) {
      sqlite
        .prepare("DELETE FROM watched_search_seen WHERE search_id = ?")
        .run(watch.id);
      sqlite.prepare("DELETE FROM watched_searches WHERE id = ?").run(watch.id);
    }
  }
  // Review is gallery-wide, including retained rows from already removed watches.
  sqlite.exec(`UPDATE watched_search_new AS discovery SET reviewed_at =
    (SELECT MAX(reviewed_at) FROM watched_search_new AS other
      WHERE other.source = discovery.source AND other.gallery_id = discovery.gallery_id)
    WHERE EXISTS (SELECT 1 FROM watched_search_new AS other
      WHERE other.source = discovery.source AND other.gallery_id = discovery.gallery_id AND other.reviewed_at IS NOT NULL)`);
}

/**
 * Existing installs keep the provider's default title until the user picks a
 * title language. One that has an account or a Kavita connection is existing.
 */
export function keepProviderTitles(sqlite: Database.Database): void {
  sqlite.exec(`INSERT OR IGNORE INTO key_value_store (key, value_json)
    SELECT 'titleLanguage', '"provider"'
    WHERE EXISTS (SELECT 1 FROM key_value_store WHERE key IN ('app-auth', 'kavita'))`);
}

export function splitLegacyJobState(sqlite: Database.Database): void {
  const rows = rowsOf(
    sqlite.prepare("SELECT id, payload_json, state_json FROM jobs").all(),
    { id: "number", payload_json: "string", state_json: "string | null" }
  );
  const update = sqlite.prepare(
    "UPDATE jobs SET payload_json = ?, state_json = ? WHERE id = ?"
  );
  for (const row of rows) {
    try {
      const command: unknown = JSON.parse(row.payload_json);
      if (!isRecord(command)) continue;
      const stored: unknown = JSON.parse(row.state_json ?? "{}");
      const state = isRecord(stored) ? stored : {};
      for (const key of [
        "context",
        "contextPendingSeriesIds",
        "mergeDownloadIds",
      ]) {
        if (command[key] !== undefined) {
          if (state[key] === undefined) state[key] = command[key];
          delete command[key];
        }
      }
      update.run(JSON.stringify(command), JSON.stringify(state), row.id);
    } catch {
      /* Invalid legacy commands remain inspectable and fail validation when executed. */
    }
  }
}

export function keepDoujinFeatures(sqlite: Database.Database): void {
  const account = sqlite
    .prepare("SELECT value_json FROM key_value_store WHERE key = 'app-auth'")
    .pluck()
    .get();
  if (
    typeof account === "string" &&
    hasFields(parseJson(account), {
      username: "string",
      salt: "string",
      passwordHash: "string",
    })
  )
    sqlite.exec(`INSERT OR IGNORE INTO key_value_store (key, value_json)
          VALUES ('doujinFeatures', '"on"')`);
}
