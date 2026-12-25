import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

/**
 * Take a database at the latest version back to `version` with `undo`, insert
 * `rows` as that version stored them, and upgrade it again.
 */
function upgradeFrom(version: number, undo: string, rows: string) {
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  sqlite.exec(`${undo}
    DELETE FROM schema_migrations WHERE version > ${version};
    ${rows}`);
  migrateSchema(sqlite);
  return (sql: string) => sqlite.prepare(sql);
}

const FINDS = `
  INSERT INTO better_edition_finds (connection_key, source, gallery_id, title, page_count, found_at, dismissed_at)
    VALUES ('kavita.example', 'hitomi', '700', 'Work One [Uncensored]', 20, '2026-01-01T00:00:00.000Z', NULL),
           ('kavita.example', 'nhentai', '701', 'Work Two [Uncensored]', 31, '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z');`;
const KEPT_FINDS = [
  {
    gallery_id: "700",
    title: "Work One [Uncensored]",
    page_count: 20,
    dismissed_at: null,
  },
  {
    gallery_id: "701",
    title: "Work Two [Uncensored]",
    page_count: 31,
    dismissed_at: "2026-01-03T00:00:00.000Z",
  },
];
const SEARCHED = `
  INSERT INTO better_edition_searched (connection_key, source, archive_path, artist, metadata_json, searched_at)
    VALUES ('kavita.example', 'hitomi', '/library/one.cbz', 'sample artist', '[]', 1767225600000);`;
const FINGERPRINT = `
  INSERT INTO image_fingerprints (source, item_id, stamp, version, page_count, fingerprints_json, used_at)
    VALUES ('library', '/library/one.cbz', '1-2', 1, 20, '{}', 1767225600000);`;
const drop = (table: string, ...columns: string[]) =>
  columns.map((c) => `ALTER TABLE ${table} DROP COLUMN ${c};`).join("\n");
const dropPageSizes = drop("better_edition_finds", "page_width", "page_height");

for (const [version, undo, added, rows = ""] of [
  [45, drop("better_edition_searched", "rule_version"), [], SEARCHED],
  [
    46,
    `${dropPageSizes} DROP TABLE image_fingerprints;`,
    ["page_width", "page_height"],
    SEARCHED,
  ],
  [
    47,
    dropPageSizes + drop("image_fingerprints", "page_width", "page_height"),
    ["page_width", "page_height"],
    FINGERPRINT,
  ],
  [48, drop("better_edition_finds", "title_alt"), ["title_alt"]],
  [
    49,
    drop("better_edition_finds", "owned_uncensored_json"),
    ["owned_uncensored_json"],
  ],
] as [number, string, string[], string?][])
  test(`upgrading from version ${version} keeps finds and dismissals, with what they did not record unknown`, () => {
    const query = upgradeFrom(version, undo, FINDS + rows);
    const columns = [...Object.keys(KEPT_FINDS[0]!), ...added];
    assert.deepEqual(
      query(
        `SELECT ${columns.join(", ")} FROM better_edition_finds ORDER BY gallery_id`
      ).all(),
      KEPT_FINDS.map((find) => ({
        ...find,
        ...Object.fromEntries(added.map((column) => [column, null])),
      }))
    );
    assert.deepEqual(
      query(
        "SELECT archive_path, searched_at, rule_version FROM better_edition_searched"
      ).all(),
      rows === SEARCHED
        ? [
            {
              archive_path: "/library/one.cbz",
              searched_at: 1767225600000,
              rule_version: null,
            },
          ]
        : []
    );
    assert.deepEqual(
      query(
        "SELECT item_id, page_count, page_width, page_height FROM image_fingerprints"
      ).all(),
      rows === FINGERPRINT
        ? [
            {
              item_id: "/library/one.cbz",
              page_count: 20,
              page_width: null,
              page_height: null,
            },
          ]
        : []
    );
  });

test("the table of image fingerprints holds one row per gallery or archive after an upgrade", () => {
  const query = upgradeFrom(46, "DROP TABLE image_fingerprints;", "");
  const insert = query(
    `INSERT INTO image_fingerprints (source, item_id, version, fingerprints_json, used_at)
      VALUES (?, ?, 1, '{}', 1767225600000)`
  );
  insert.run("hitomi", "700");
  insert.run("nhentai", "700");
  assert.throws(() => insert.run("hitomi", "700"), /UNIQUE constraint failed/);
  const used = query(
    "EXPLAIN QUERY PLAN DELETE FROM image_fingerprints WHERE source <> 'library' AND used_at < 1"
  ).all();
  assert.match(JSON.stringify(used), /idx_image_fingerprints_used/);
});

test("upgrading adds the table of checked galleries, empty, and keeps the recorded tags", () => {
  const query = upgradeFrom(
    50,
    "DROP TABLE gallery_editions;",
    `INSERT INTO gallery_tags (source, gallery_id, title, tags_json)
      VALUES ('hitomi', '100', 'Quiet Harbour', '[{"name":"tag 1","ns":null}]');`
  );
  assert.deepEqual(query("SELECT * FROM gallery_editions").all(), []);
  assert.deepEqual(
    query("SELECT gallery_id, tags_json FROM gallery_tags").all(),
    [{ gallery_id: "100", tags_json: '[{"name":"tag 1","ns":null}]' }]
  );
  const insert = query(
    "INSERT INTO gallery_editions (source, gallery_id) VALUES (?, ?)"
  );
  insert.run("hitomi", "100");
  insert.run("nhentai", "100");
  assert.throws(() => insert.run("hitomi", "100"), /UNIQUE constraint failed/);
});

test("dismissals from before the choice existed keep hiding their gallery without a reason", () => {
  const query = upgradeFrom(
    43,
    drop("dismissed_galleries", "reason"),
    `INSERT INTO dismissed_galleries (source, gallery_id, tags_json)
      VALUES ('hitomi', '1', '["elf"]');`
  );
  assert.deepEqual(
    query(
      "SELECT gallery_id, tags_json, reason FROM dismissed_galleries"
    ).all(),
    [{ gallery_id: "1", tags_json: '["elf"]', reason: null }]
  );
});
