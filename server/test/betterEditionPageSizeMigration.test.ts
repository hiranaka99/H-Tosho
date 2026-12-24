import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

/** Take a database at the latest version back to an earlier one. */
const TAKE_BACK = {
  46: `DROP TABLE image_fingerprints;
    DELETE FROM schema_migrations WHERE version >= 47;`,
  // The table of fingerprints as it was made then, with a record.
  47: `ALTER TABLE image_fingerprints DROP COLUMN page_width;
    ALTER TABLE image_fingerprints DROP COLUMN page_height;
    DELETE FROM schema_migrations WHERE version >= 48;
    INSERT INTO image_fingerprints (source, item_id, stamp, version, page_count, fingerprints_json, used_at)
      VALUES ('library', '/library/one.cbz', '1-2', 1, 20, '{}', 1767225600000);`,
};

for (const version of [46, 47] as const)
  test(`upgrading from version ${version} keeps finds and dismissals, and adds the page sizes, still unknown`, () => {
    const sqlite = new Database(":memory:");
    migrateSchema(sqlite);
    sqlite.exec(`
    ALTER TABLE better_edition_finds DROP COLUMN page_width;
    ALTER TABLE better_edition_finds DROP COLUMN page_height;
    ${TAKE_BACK[version]}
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
    assert.equal(
      sqlite
        .prepare("SELECT MAX(version) FROM schema_migrations")
        .pluck()
        .get(),
      48
    );
    assert.deepEqual(
      sqlite
        .prepare(
          "SELECT item_id, page_count, page_width, page_height FROM image_fingerprints"
        )
        .all(),
      version === 46
        ? []
        : [
            {
              item_id: "/library/one.cbz",
              page_count: 20,
              page_width: null,
              page_height: null,
            },
          ]
    );
    sqlite.close();
  });
