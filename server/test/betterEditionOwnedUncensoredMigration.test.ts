import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

test("upgrading keeps finds and dismissals, and none is taken for a work already owned uncensored", () => {
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  // An installation from before finds kept the uncensored copies of their work: schema version 49.
  sqlite.exec(`
    ALTER TABLE better_edition_finds DROP COLUMN owned_uncensored_json;
    DELETE FROM schema_migrations WHERE version >= 50;
    INSERT INTO better_edition_finds (connection_key, source, gallery_id, title, found_at, dismissed_at)
      VALUES ('kavita.example', 'hitomi', '700', 'Work One [Uncensored]', '2026-01-01T00:00:00.000Z', NULL),
             ('kavita.example', 'nhentai', '701', 'Work Two [Uncensored]', '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
  `);

  migrateSchema(sqlite);

  assert.deepEqual(
    sqlite
      .prepare(
        "SELECT gallery_id, owned_uncensored_json, dismissed_at FROM better_edition_finds ORDER BY gallery_id"
      )
      .all(),
    [
      { gallery_id: "700", owned_uncensored_json: null, dismissed_at: null },
      {
        gallery_id: "701",
        owned_uncensored_json: null,
        dismissed_at: "2026-01-03T00:00:00.000Z",
      },
    ]
  );
  sqlite.close();
});
