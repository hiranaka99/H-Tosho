import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

test("upgrading keeps finds, dismissals and what was searched, whose records state no rule version", () => {
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  // An installation from before searches recorded their matching rule: schema version 45.
  sqlite.exec(`
    ALTER TABLE better_edition_searched DROP COLUMN rule_version;
    DELETE FROM schema_migrations WHERE version >= 46;
    INSERT INTO better_edition_finds (connection_key, source, gallery_id, title, found_at, dismissed_at)
      VALUES ('kavita.example', 'hitomi', '700', 'Work One [Uncensored]', '2026-01-01T00:00:00.000Z', NULL),
             ('kavita.example', 'nhentai', '701', 'Work Two [Uncensored]', '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
    INSERT INTO better_edition_searched (connection_key, source, archive_path, artist, metadata_json, searched_at)
      VALUES ('kavita.example', 'hitomi', '/library/one.cbz', 'sample artist', '[]', 1767225600000);
  `);

  migrateSchema(sqlite);

  assert.deepEqual(
    sqlite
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
    sqlite
      .prepare(
        "SELECT archive_path, searched_at, rule_version FROM better_edition_searched"
      )
      .all(),
    [
      {
        archive_path: "/library/one.cbz",
        searched_at: 1767225600000,
        rule_version: null,
      },
    ]
  );
  sqlite.close();
});
