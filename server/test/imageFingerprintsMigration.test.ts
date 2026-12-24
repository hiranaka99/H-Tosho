import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

test("upgrading adds the table of image fingerprints, empty, and keeps finds and what was searched", () => {
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  // An installation from before fingerprints were kept: schema version 46.
  sqlite.exec(`
    DROP TABLE image_fingerprints;
    DELETE FROM schema_migrations WHERE version >= 47;
    INSERT INTO better_edition_finds (connection_key, source, gallery_id, title, found_at)
      VALUES ('kavita.example', 'hitomi', '700', 'Work One [Uncensored]', '2026-01-01T00:00:00.000Z');
    INSERT INTO better_edition_searched (connection_key, source, archive_path, artist, metadata_json, searched_at, rule_version)
      VALUES ('kavita.example', 'hitomi', '/library/one.cbz', 'sample artist', '[]', 1767225600000, 1);
  `);

  migrateSchema(sqlite);

  const count = (table: string) =>
    sqlite.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
  assert.equal(count("image_fingerprints"), 0);
  assert.equal(count("better_edition_finds"), 1);
  assert.equal(count("better_edition_searched"), 1);
  // One row per gallery or archive, as on a new installation.
  const insert = sqlite.prepare(
    `INSERT INTO image_fingerprints (source, item_id, version, fingerprints_json, used_at)
      VALUES (?, ?, 1, '{}', 1767225600000)`
  );
  insert.run("hitomi", "700");
  insert.run("nhentai", "700");
  assert.throws(() => insert.run("hitomi", "700"), /UNIQUE constraint failed/);
  const used = sqlite
    .prepare(
      "EXPLAIN QUERY PLAN DELETE FROM image_fingerprints WHERE source <> 'library' AND used_at < 1"
    )
    .all();
  assert.match(JSON.stringify(used), /idx_image_fingerprints_used/);
  sqlite.close();
});
