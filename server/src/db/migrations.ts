import type Database from "better-sqlite3";
import { getTableName, SQL } from "drizzle-orm";
import { getTableConfig, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import * as schema from "./schema.js";
import { registerWarningCheck } from "./jobAttention.js";
import { migrateLegacyColumns } from "./legacyColumns.js";
import { addColumns, quote, tableColumns } from "./tableInfo.js";
import { seedUpgradeBaselines } from "./upgradeBaselines.js";
import { isMetadataSnapshot } from "../contracts/metadataHistory.js";
import { changedMetadataFields } from "../contracts/metadataRestore.js";
import {
  hasFields,
  isRecord,
  parseJson,
  rowOf,
  rowsOf,
  type Fields,
} from "../contracts/guards.js";

const dialect = new SQLiteSyncDialect();
const columnList = (cols: { name: string }[]) =>
  cols.map((column) => quote(column.name)).join(", ");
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
      const actions = [
        foreignKey.onDelete && `ON DELETE ${foreignKey.onDelete.toUpperCase()}`,
        foreignKey.onUpdate && `ON UPDATE ${foreignKey.onUpdate.toUpperCase()}`,
      ].filter(Boolean);
      return [
        `FOREIGN KEY (${columnList(reference.columns)})`,
        `REFERENCES ${quote(getTableName(reference.foreignTable))} (${columnList(reference.foreignColumns)})`,
        ...actions,
      ].join(" ");
    });
    sqlite.exec(
      `CREATE TABLE IF NOT EXISTS ${quote(table.name)} (${[...columns, ...foreignKeys].join(", ")})`
    );
  }
}

function createIndexes(sqlite: Database.Database, only?: string): void {
  for (const table of tables) {
    if (only && table.name !== only) continue;
    for (const index of table.indexes) {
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
  addColumns(sqlite, "metadata_operations", {
    changed_fields_json: "TEXT NOT NULL DEFAULT '[]'",
  });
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

const SCHEMA_VERSION = 54;

const RETIRED_COVER_COLUMNS = [
  "status",
  "before_state",
  "before_asset_id",
  "before_locked",
  "before_evidence_json",
  "before_reason",
  "after_state",
  "after_asset_id",
  "after_locked",
  "after_evidence_json",
  "after_reason",
  "requested_lock",
  "reserved_bytes",
] as const;

/** Drop the retired cover-history table, dead cover indexes, and unused checkpoint columns. */
function retireCoverHistory(sqlite: Database.Database): void {
  sqlite.exec(`
    DROP TABLE IF EXISTS metadata_assets;
    DROP INDEX IF EXISTS idx_metadata_series_covers_before;
    DROP INDEX IF EXISTS idx_metadata_series_covers_after;
    DROP INDEX IF EXISTS idx_metadata_series_covers_reserved;
    DROP INDEX IF EXISTS idx_metadata_volume_covers_before;
    DROP INDEX IF EXISTS idx_metadata_volume_covers_after;
    DROP INDEX IF EXISTS idx_metadata_volume_covers_reserved;
  `);
  for (const table of ["metadata_series_covers", "metadata_volume_covers"]) {
    const existing = tableColumns(sqlite, table);
    for (const column of RETIRED_COVER_COLUMNS) {
      if (existing.has(column))
        sqlite.exec(`ALTER TABLE ${quote(table)} DROP COLUMN ${quote(column)}`);
    }
  }
}

/**
 * Schema upgrades indexed by version number (1..SCHEMA_VERSION). Versions not
 * listed here only added tables or indexes that `createSchemaTables` /
 * `createIndexes` create directly. Building the map runs none of them.
 */
function schemaMigrations(
  sqlite: Database.Database
): ReadonlyMap<number, () => void> {
  // Capture this before migration 1 creates the store on a fresh install.
  const existingInstall = tableColumns(sqlite, "key_value_store").size > 0;
  const add = (table: string, columns: Record<string, string>) =>
    addColumns(sqlite, table, columns);
  return new Map<number, () => void>([
    [
      1,
      () => {
        migrateLegacyColumns(sqlite);
        createIndexes(sqlite, "owned_galleries");
        sqlite.exec(`INSERT OR IGNORE INTO owned_galleries (source, gallery_id)
          SELECT source, gallery_id FROM gallery_tags UNION SELECT source, gallery_id FROM download_queue WHERE status = 'completed'`);
        sqlite.exec("DROP TABLE IF EXISTS mangadex_catalog");
      },
    ],
    [
      2,
      () => {
        add("jobs", {
          state_json: "TEXT NOT NULL DEFAULT '{}'",
          error_code: "TEXT",
        });
        add("download_queue", {
          phase: "TEXT",
          error_code: "TEXT",
          retry_at: "TEXT",
          retry_count: "INTEGER NOT NULL DEFAULT 0",
          attempt: "INTEGER NOT NULL DEFAULT 0",
          revision: "INTEGER NOT NULL DEFAULT 0",
        });
        sqlite.exec(
          "UPDATE download_queue SET error_code = 'cancelled' WHERE status = 'failed' AND error_message = 'Cancelled by user'"
        );
        splitLegacyJobState(sqlite);
      },
    ],
    [
      6,
      () => add("metadata_operations", { restored_from_operation_id: "TEXT" }),
    ],
    [
      7,
      () => {
        for (const table of [
          "metadata_restore_previews",
          "metadata_restore_plans",
        ])
          add(table, { archives_json: "TEXT NOT NULL DEFAULT '[]'" });
      },
    ],
    [
      10,
      () => {
        createIndexes(sqlite, "watched_search_new");
        createIndexes(sqlite, "watched_search_seen");
        migrateFollowing(sqlite);
      },
    ],
    [
      12,
      () => {
        add("watched_searches", {
          notification_mode: "TEXT NOT NULL DEFAULT 'immediate'",
        });
        // Intentionally no historic discovery -> outbox replay.
      },
    ],
    [
      13,
      () => {
        for (const table of [
          "metadata_restore_previews",
          "metadata_restore_plans",
        ])
          add(table, { covers_json: "TEXT NOT NULL DEFAULT '[]'" });
        add("metadata_series_covers", {
          after_evidence_json: "TEXT",
          requested_lock: "INTEGER",
          write_acknowledged: "INTEGER NOT NULL DEFAULT 0",
        });
      },
    ],
    [14, () => markOldFindsNotified(sqlite)],
    [
      15,
      () => {
        // Freeze a queued gallery's canonical origin so a Settings/site change
        // never rewrites where an in-flight or resumed task resolves from.
        add("download_queue", { source_url: "TEXT" });
      },
    ],
    [
      16,
      () => {
        // Persist parodies/characters/groups on gallery_tags and dismissed
        // gallery metadata so recommendations can learn from parodies and dismissals.
        add("gallery_tags", {
          parodies_json: "TEXT NOT NULL DEFAULT '[]'",
          characters_json: "TEXT NOT NULL DEFAULT '[]'",
          groups_json: "TEXT NOT NULL DEFAULT '[]'",
        });
        add("dismissed_galleries", {
          title: "TEXT",
          artists_json: "TEXT NOT NULL DEFAULT '[]'",
          tags_json: "TEXT NOT NULL DEFAULT '[]'",
        });
      },
    ],
    [
      18,
      () => {
        // The claim index gains `priority DESC, id` so claimNext needs no temp
        // sort; IF NOT EXISTS cannot redefine an index, so rebuild it.
        sqlite.exec("DROP INDEX IF EXISTS idx_download_queue_claim");
      },
    ],
    [
      19,
      () => {
        // Scheduled refreshes of matched series, and better-edition context on Following finds.
        add("watched_search_new", { better_edition_json: "TEXT" });
      },
    ],
    [
      20,
      () => {
        sqlite.exec(`
          DROP INDEX IF EXISTS idx_watched_search_new_found;
          DROP INDEX IF EXISTS idx_watched_search_new_gallery;
          DROP INDEX IF EXISTS idx_watched_search_new_dedupe;
          DROP INDEX IF EXISTS idx_download_queue_status_id;
          DROP INDEX IF EXISTS idx_jobs_finished_at;
        `);
      },
    ],
    [
      23,
      () => {
        // Tasks dismissed from Needs attention. Existing rows stay NULL, so
        // tasks already flagged keep needing attention until the user dismisses them.
        add("jobs", { dismissed_at: "TEXT" });
      },
    ],
    [
      27,
      () => {
        // Legacy backfill for installs upgrading past schema 26.
        add("watched_searches", { seen_count: "INTEGER NOT NULL DEFAULT 0" });
        sqlite.exec(`UPDATE watched_searches SET seen_count =
          (SELECT count(*) FROM watched_search_seen WHERE search_id = watched_searches.id)`);
      },
    ],
    [
      28,
      () => {
        // Genres and web links on saved Kavita series search metadata, so
        // recommendation taste signals can start from it. Existing rows stay NULL
        // and are read from Kavita again.
        add("series_search_metadata", {
          genres_json: "TEXT",
          web_links: "TEXT",
        });
      },
    ],
    [
      31,
      () => {
        // Match the per-series ordering of both history and retention.
        sqlite.exec("DROP INDEX IF EXISTS idx_metadata_operations_series");
        backfillHistoryChanges(sqlite);
      },
    ],
    [
      32,
      () => {
        // Classify retained results once, including dismissed Tasks that
        // can later be restored. SQLite streams one result at a time.
        add("jobs", { has_warnings: "INTEGER NOT NULL DEFAULT 0" });
        registerWarningCheck(sqlite);
        sqlite.exec(`UPDATE jobs SET has_warnings = 1
          WHERE status = 'completed' AND result_json IS NOT NULL
            AND htosho_has_warnings(result_json)`);
      },
    ],
    [
      34,
      () => {
        // Each Better Edition view has its own partial index in display order.
        sqlite.exec("DROP INDEX IF EXISTS idx_better_edition_finds_listing");
      },
    ],
    [
      35,
      () => {
        // The series each library already held when a scan first saw it.
        createIndexes(sqlite, "library_baselines");
        seedUpgradeBaselines(sqlite);
      },
    ],
    [
      37,
      () => {
        // New installs start with English titles, existing ones keep theirs.
        keepProviderTitles(sqlite);
      },
    ],
    [
      38,
      () => {
        // An install that already has an account keeps the doujinshi
        // features; a new one asks once its account is created.
        keepDoujinFeatures(sqlite);
      },
    ],
    [
      39,
      () => {
        // Only a new install waits for Home before its first report.
        if (existingInstall) keepUsageReporting(sqlite);
      },
    ],
    [41, () => add("library_overrides", { title_language: "TEXT" })],
    [
      42,
      () => {
        // Existing libraries continue to follow Kavita's type.
        add("library_overrides", {
          content_type: "TEXT NOT NULL DEFAULT 'automatic'",
        });
      },
    ],
    [
      43,
      () => {
        // Preserve the identification a matching Task replaced.
        add("metadata_operations", {
          match_undo: "TEXT",
          match_before_json: "TEXT",
          match_after_json: "TEXT",
        });
      },
    ],
    [
      44,
      () => {
        // Why a pick was dismissed. Earlier dismissals stay NULL.
        add("dismissed_galleries", { reason: "TEXT" });
      },
    ],
    [
      46,
      () => {
        // The matching rule each Better Edition Search record was made with.
        add("better_edition_searched", { rule_version: "INTEGER" });
      },
    ],
    [
      48,
      () => {
        // Typical page size of stored finds and image fingerprints.
        add("better_edition_finds", {
          page_width: "INTEGER",
          page_height: "INTEGER",
        });
        add("image_fingerprints", {
          page_width: "INTEGER",
          page_height: "INTEGER",
        });
      },
    ],
    [49, () => add("better_edition_finds", { title_alt: "TEXT" })],
    [50, () => add("better_edition_finds", { owned_uncensored_json: "TEXT" })],
    [
      52,
      () => {
        // Tasks of types that no longer exist, which the Task list can't read.
        const retired =
          "SELECT id FROM jobs WHERE type IN ('scan-library-gaps', 'match-library', 'clear-overrides')";
        sqlite.exec(`
          DELETE FROM job_logs WHERE job_id IN (${retired});
          DELETE FROM task_matches WHERE job_id IN (${retired});
          DELETE FROM jobs WHERE id IN (${retired});
        `);
      },
    ],
    [54, () => retireCoverHistory(sqlite)],
  ]);
}

function keepUsageReporting(sqlite: Database.Database): void {
  sqlite.exec(`INSERT OR IGNORE INTO key_value_store (key, value_json)
    SELECT 'usageNotice', CASE WHEN EXISTS (
      SELECT 1 FROM key_value_store WHERE key = 'sendUsageData' AND value_json = 'false'
    ) THEN '"dismissed"' ELSE '"ready"' END`);
}

function appliedVersions(sqlite: Database.Database): Set<number> {
  return new Set(
    tableColumns(sqlite, "schema_migrations").size
      ? rowsOf(sqlite.prepare("SELECT version FROM schema_migrations").all(), {
          version: "number",
        }).map((row) => row.version)
      : []
  );
}

/** The schema versions the database lacks. Reads only. */
function pendingVersions(sqlite: Database.Database): number[] {
  const applied = appliedVersions(sqlite);
  const missing: number[] = [];
  for (let version = 1; version <= SCHEMA_VERSION; version++)
    if (!applied.has(version)) missing.push(version);
  return missing;
}

/** Whether `migrateSchema` would change the database. Reads only. */
export const hasPendingMigrations = (sqlite: Database.Database): boolean =>
  pendingVersions(sqlite).length > 0;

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
    const pending = pendingVersions(sqlite);
    if (!pending.length) return;
    const stamp = sqlite.prepare(
      "INSERT INTO schema_migrations (version) VALUES (?)"
    );
    const hasExistingTables =
      sqlite
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name <> 'schema_migrations' LIMIT 1"
        )
        .get() !== undefined;
    // A brand-new database already gets the latest schema from createSchemaTables
    // and createIndexes; skip historical upgrade steps (including retired columns).
    // Any future migration that seeds required default rows on fresh installs
    // must run outside this fast path.
    if (!hasExistingTables && pending.length === SCHEMA_VERSION) {
      createSchemaTables(sqlite);
      createIndexes(sqlite);
      for (let version = 1; version <= SCHEMA_VERSION; version++)
        stamp.run(version);
      return;
    }
    const migrations = schemaMigrations(sqlite);
    createSchemaTables(sqlite);
    for (const version of pending) {
      migrations.get(version)?.();
      stamp.run(version);
    }
    // Last, once every column an index names exists.
    createIndexes(sqlite);
  })();
}

/** Finds from before notifications were tracked count as notified, so none is replayed. */
function markOldFindsNotified(sqlite: Database.Database): void {
  addColumns(sqlite, "watched_search_new", {
    notification_attempted_at: "TEXT",
  });
  sqlite.exec(
    "UPDATE watched_search_new SET notification_attempted_at = found_at WHERE notification_attempted_at IS NULL"
  );
}

/** Migration 10: retain history while consolidating old non-unique watch identities. */
function migrateFollowing(sqlite: Database.Database): void {
  addColumns(sqlite, "watched_searches", {
    display_name: "TEXT",
    paused_at: "TEXT",
    interval_minutes: "INTEGER",
    revision: "INTEGER NOT NULL DEFAULT 0",
    next_check_at: "TEXT",
    last_failed_at: "TEXT",
  });
  addColumns(sqlite, "watched_search_new", {
    watch_label: "TEXT NOT NULL DEFAULT ''",
  });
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
function keepProviderTitles(sqlite: Database.Database): void {
  sqlite.exec(`INSERT OR IGNORE INTO key_value_store (key, value_json)
    SELECT 'titleLanguage', '"provider"'
    WHERE EXISTS (SELECT 1 FROM key_value_store WHERE key IN ('app-auth', 'kavita'))`);
}

function splitLegacyJobState(sqlite: Database.Database): void {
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

function keepDoujinFeatures(sqlite: Database.Database): void {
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
