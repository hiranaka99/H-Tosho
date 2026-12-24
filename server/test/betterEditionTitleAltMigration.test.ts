import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

test("upgrading keeps finds and dismissals, whose alternate titles are still unknown", () => {
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  // An installation from before finds kept their alternate title: schema version 48.
  sqlite.exec(`
    ALTER TABLE better_edition_finds DROP COLUMN title_alt;
    DELETE FROM schema_migrations WHERE version >= 49;
    INSERT INTO better_edition_finds (connection_key, source, gallery_id, title, found_at, dismissed_at)
      VALUES ('kavita.example', 'hitomi', '700', 'Work One [Uncensored]', '2026-01-01T00:00:00.000Z', NULL),
             ('kavita.example', 'nhentai', '701', 'Work Two [Uncensored]', '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
  `);

  migrateSchema(sqlite);

  assert.deepEqual(
    sqlite
      .prepare(
        "SELECT gallery_id, title, title_alt, dismissed_at FROM better_edition_finds ORDER BY gallery_id"
      )
      .all(),
    [
      {
        gallery_id: "700",
        title: "Work One [Uncensored]",
        title_alt: null,
        dismissed_at: null,
      },
      {
        gallery_id: "701",
        title: "Work Two [Uncensored]",
        title_alt: null,
        dismissed_at: "2026-01-03T00:00:00.000Z",
      },
    ]
  );
  sqlite.close();
});
