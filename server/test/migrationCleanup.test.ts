import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

test("upgrading removes Tasks of retired types with their logs and keeps the others", () => {
  const db = new Database(":memory:");
  try {
    migrateSchema(db);
    db.exec("DELETE FROM schema_migrations WHERE version = 52");
    const types = [
      "scan-library-gaps",
      "match-library",
      "clear-overrides",
      "scan-new",
    ];
    for (const [index, type] of types.entries()) {
      const id = index + 1;
      db.prepare("INSERT INTO jobs (id, type) VALUES (?, ?)").run(id, type);
      db.prepare(
        "INSERT INTO job_logs (job_id, level, message) VALUES (?, 'info', 'line')"
      ).run(id);
    }
    migrateSchema(db);
    assert.deepEqual(db.prepare("SELECT id, type FROM jobs").all(), [
      { id: 4, type: "scan-new" },
    ]);
    assert.deepEqual(db.prepare("SELECT job_id FROM job_logs").all(), [
      { job_id: 4 },
    ]);
  } finally {
    db.close();
  }
});

test("upgrading from v4.1/v4.2 databases without match_updates succeeds across index and table migrations", () => {
  for (const baseVersion of [16, 17]) {
    const db = new Database(":memory:");
    try {
      migrateSchema(db);
      // Rewind to a pre-v4.3 database where match_updates does not exist yet
      // and idx_download_queue_claim has the older definition.
      db.exec("DROP TABLE match_updates");
      db.exec("DROP INDEX IF EXISTS idx_download_queue_claim");
      db.exec(
        "CREATE INDEX idx_download_queue_claim ON download_queue (status, id)"
      );
      db.exec(`DELETE FROM schema_migrations WHERE version > ${baseVersion}`);

      migrateSchema(db);

      const matchUpdatesTable = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'match_updates'"
        )
        .get();
      assert.ok(
        matchUpdatesTable,
        `match_updates table must exist after upgrading from migration ${baseVersion}`
      );
      const matchUpdatesIdx = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_match_updates_series'"
        )
        .get();
      assert.ok(
        matchUpdatesIdx,
        `idx_match_updates_series must exist after upgrading from migration ${baseVersion}`
      );
      const claimIdx = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_download_queue_claim'"
        )
        .get() as { sql: string } | undefined;
      assert.match(
        claimIdx?.sql ?? "",
        /"priority" DESC/i,
        `idx_download_queue_claim must be rebuilt with priority DESC from migration ${baseVersion}`
      );
    } finally {
      db.close();
    }
  }
});

test("fresh databases stamp the latest schema directly without creating retired columns or tables", () => {
  const db = new Database(":memory:");
  try {
    migrateSchema(db);
    assert.equal(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'metadata_assets'"
        )
        .get(),
      undefined
    );
    const watchCols = new Set(
      (
        db.prepare("PRAGMA table_info(watched_searches)").all() as {
          name: string;
        }[]
      ).map((col) => col.name)
    );
    assert.equal(watchCols.has("seen_count"), false);
    assert.equal(watchCols.has("last_attempted_at"), false);
    const seriesCoverCols = (
      db.prepare("PRAGMA table_info(metadata_series_covers)").all() as {
        name: string;
      }[]
    ).map((col) => col.name);
    assert.deepEqual(seriesCoverCols, ["operation_id", "write_acknowledged"]);
  } finally {
    db.close();
  }
});
