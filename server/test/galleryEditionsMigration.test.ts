import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

test("upgrading adds the table of checked galleries, empty, and keeps the recorded tags", () => {
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  // An installation from before cut-off tags were looked for: schema version 50.
  sqlite.exec(`
    DROP TABLE gallery_editions;
    DELETE FROM schema_migrations WHERE version >= 51;
    INSERT INTO gallery_tags (source, gallery_id, title, tags_json)
      VALUES ('hitomi', '100', 'Quiet Harbour', '[{"name":"tag 1","ns":null}]');
  `);

  migrateSchema(sqlite);

  assert.deepEqual(sqlite.prepare("SELECT * FROM gallery_editions").all(), []);
  assert.deepEqual(
    sqlite.prepare("SELECT gallery_id, tags_json FROM gallery_tags").all(),
    [{ gallery_id: "100", tags_json: '[{"name":"tag 1","ns":null}]' }]
  );
  // One row per gallery, as on a new installation.
  const insert = sqlite.prepare(
    "INSERT INTO gallery_editions (source, gallery_id) VALUES (?, ?)"
  );
  insert.run("hitomi", "100");
  insert.run("nhentai", "100");
  assert.throws(() => insert.run("hitomi", "100"), /UNIQUE constraint failed/);
  sqlite.close();
});
