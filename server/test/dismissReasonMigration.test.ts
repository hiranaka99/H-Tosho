import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

test("dismissals from before the choice existed keep hiding their gallery without a reason", () => {
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  sqlite.exec(`
    ALTER TABLE dismissed_galleries DROP COLUMN reason;
    DELETE FROM schema_migrations WHERE version >= 44;
    INSERT INTO dismissed_galleries (source, gallery_id, tags_json)
      VALUES ('hitomi', '1', '["elf"]');
  `);
  migrateSchema(sqlite);
  assert.deepEqual(
    sqlite
      .prepare("SELECT gallery_id, tags_json, reason FROM dismissed_galleries")
      .all(),
    [{ gallery_id: "1", tags_json: '["elf"]', reason: null }]
  );
});
