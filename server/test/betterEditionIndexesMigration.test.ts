/**
 * Indexes for listing Better Edition finds and for the
 * memory of what a Better Edition Search searched. Upgrading keeps every
 * stored find and memory record, and the listing and memory queries read
 * through the new indexes instead of scanning and sorting the tables.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-indexes-migration-")
);
const file = path.join(dataDir, "htosho.db");

// An installation from before these indexes, with finds and memory stored: schema version 28.
const legacy = new Database(file);
migrateSchema(legacy);
legacy.exec(`
  DROP INDEX IF EXISTS idx_better_edition_finds_waiting;
  DROP INDEX IF EXISTS idx_better_edition_finds_dismissed;
  DROP INDEX IF EXISTS idx_better_edition_searched_recent;
  DROP INDEX IF EXISTS idx_better_edition_searched_archive;
  DELETE FROM schema_migrations WHERE version >= 29;
  INSERT INTO better_edition_finds (connection_key, source, gallery_id, title, found_at, dismissed_at)
    VALUES ('kavita.example', 'hitomi', '700', 'Work One [Uncensored]', '2026-01-01T00:00:00.000Z', NULL),
           ('kavita.example', 'nhentai', '701', 'Work Two [Uncensored]', '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
  INSERT INTO better_edition_searched (connection_key, source, archive_path, artist, metadata_json, searched_at)
    VALUES ('kavita.example', 'hitomi', '/library/one.cbz', 'sample artist', '[]', 1767225600000);
`);
// Also exercise the upgrade for installations already using the old listing index.
migrateSchema(legacy);
legacy.exec(`
  DROP INDEX idx_better_edition_finds_waiting;
  DROP INDEX idx_better_edition_finds_dismissed;
  CREATE INDEX idx_better_edition_finds_listing ON better_edition_finds
    (connection_key, dismissed_at, found_at DESC, id DESC);
  DELETE FROM schema_migrations WHERE version >= 30;
`);
legacy.close();

const db = new Database(file);
migrateSchema(db);
after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** How SQLite plans a query, one step per line. */
const plan = (query: string, ...params: unknown[]) =>
  db
    .prepare(`EXPLAIN QUERY PLAN ${query}`)
    .all(...params)
    .map((row) => (row as { detail: string }).detail)
    .join("\n");

test("upgrading keeps the stored finds and the memory of what was searched", () => {
  assert.deepEqual(
    db
      .prepare(
        "SELECT gallery_id, dismissed_at FROM better_edition_finds ORDER BY gallery_id"
      )
      .all(),
    [
      { gallery_id: "700", dismissed_at: null },
      { gallery_id: "701", dismissed_at: "2026-01-03T00:00:00.000Z" },
    ]
  );
  assert.deepEqual(
    db
      .prepare("SELECT archive_path, artist FROM better_edition_searched")
      .all(),
    [{ archive_path: "/library/one.cbz", artist: "sample artist" }]
  );
});

test("the waiting finds are read newest first through an index, without a sort", () => {
  const steps = plan(
    `SELECT * FROM better_edition_finds
      WHERE connection_key = ? AND dismissed_at IS NULL
      ORDER BY found_at DESC, id DESC`,
    "kavita.example"
  );
  assert.match(steps, /USING INDEX idx_better_edition_finds_waiting/);
  assert.doesNotMatch(steps, /TEMP B-TREE/);
});

test("dismissed finds are read in dismissal order without a sort", () => {
  const steps = plan(
    `SELECT * FROM better_edition_finds
      WHERE connection_key = ? AND dismissed_at IS NOT NULL
      ORDER BY dismissed_at DESC, id DESC`,
    "kavita.example"
  );
  assert.match(steps, /USING INDEX idx_better_edition_finds_dismissed/);
  assert.doesNotMatch(steps, /TEMP B-TREE/);
});

test("the memory of a Kavita server's recent searches is read through an index", () => {
  const steps = plan(
    `SELECT * FROM better_edition_searched
      WHERE connection_key = ? AND searched_at >= ?`,
    "kavita.example",
    0
  );
  assert.match(steps, /USING INDEX idx_better_edition_searched_recent/);
});

test("forgetting a deleted copy finds its memory records through an index", () => {
  const steps = plan(
    "DELETE FROM better_edition_searched WHERE archive_path IN (?, ?)",
    "/library/one.cbz",
    "/library/two.cbz"
  );
  assert.match(steps, /USING INDEX idx_better_edition_searched_archive/);
});
