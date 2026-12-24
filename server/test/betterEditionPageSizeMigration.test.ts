import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

test("upgrading keeps finds and dismissals, which state no page size", () => {
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  // An installation from before finds stated their page size: schema version 46.
  sqlite.exec(`
    ALTER TABLE better_edition_finds DROP COLUMN page_width;
    ALTER TABLE better_edition_finds DROP COLUMN page_height;
    DELETE FROM schema_migrations WHERE version >= 47;
    INSERT INTO better_edition_finds (connection_key, source, gallery_id, title, page_count, found_at, dismissed_at)
      VALUES ('kavita.example', 'hitomi', '700', 'Work One [Uncensored]', 20, '2026-01-01T00:00:00.000Z', NULL),
             ('kavita.example', 'nhentai', '701', 'Work Two [Uncensored]', 31, '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
  `);

  migrateSchema(sqlite);

  assert.deepEqual(
    sqlite
      .prepare(
        "SELECT gallery_id, page_count, page_width, page_height, dismissed_at FROM better_edition_finds ORDER BY gallery_id"
      )
      .all(),
    [
      {
        gallery_id: "700",
        page_count: 20,
        page_width: null,
        page_height: null,
        dismissed_at: null,
      },
      {
        gallery_id: "701",
        page_count: 31,
        page_width: null,
        page_height: null,
        dismissed_at: "2026-01-03T00:00:00.000Z",
      },
    ]
  );
  sqlite.close();
});
