import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";
import Database from "better-sqlite3";
import { createSchemaTables, migrateSchema } from "../src/db/migrations.js";
import { makeTempDir } from "./helpers/tempDir.js";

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
  return {
    sqlite,
    query: (sql: string) => sqlite.prepare(sql),
  };
}

const drop = (table: string, ...columns: string[]) =>
  columns.map((c) => `ALTER TABLE ${table} DROP COLUMN ${c};`).join("\n");

// ---------------------------------------------------------------------------
// Better Edition indexes (migrations 29 & 34)
// ---------------------------------------------------------------------------

function upgradedDb() {
  const db = new Database(":memory:");
  migrateSchema(db);
  db.exec(`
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
  migrateSchema(db);
  db.exec(`
    DROP INDEX idx_better_edition_finds_waiting;
    DROP INDEX idx_better_edition_finds_dismissed;
    CREATE INDEX idx_better_edition_finds_listing ON better_edition_finds
      (connection_key, dismissed_at, found_at DESC, id DESC);
    DELETE FROM schema_migrations WHERE version >= 34;
  `);
  migrateSchema(db);
  return db;
}

const plan = (db: Database.Database, query: string, ...params: unknown[]) =>
  db
    .prepare(`EXPLAIN QUERY PLAN ${query}`)
    .all(...params)
    .map((row) => (row as { detail: string }).detail)
    .join("\n");

describe("better edition index migrations", () => {
  test("upgrading keeps the stored finds and the memory of what was searched", () => {
    const db = upgradedDb();
    try {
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
    } finally {
      db.close();
    }
  });

  test("the waiting finds are read newest first through an index, without a sort", () => {
    const db = upgradedDb();
    try {
      const steps = plan(
        db,
        `SELECT * FROM better_edition_finds
          WHERE connection_key = ? AND dismissed_at IS NULL
          ORDER BY found_at DESC, id DESC`,
        "kavita.example"
      );
      assert.match(steps, /USING INDEX idx_better_edition_finds_waiting/);
      assert.doesNotMatch(steps, /TEMP B-TREE/);
    } finally {
      db.close();
    }
  });

  test("dismissed finds are read in dismissal order without a sort", () => {
    const db = upgradedDb();
    try {
      const steps = plan(
        db,
        `SELECT * FROM better_edition_finds
          WHERE connection_key = ? AND dismissed_at IS NOT NULL
          ORDER BY dismissed_at DESC, id DESC`,
        "kavita.example"
      );
      assert.match(steps, /USING INDEX idx_better_edition_finds_dismissed/);
      assert.doesNotMatch(steps, /TEMP B-TREE/);
    } finally {
      db.close();
    }
  });

  test("the memory of a Kavita server's recent searches is read through an index", () => {
    const db = upgradedDb();
    try {
      const steps = plan(
        db,
        `SELECT * FROM better_edition_searched
          WHERE connection_key = ? AND searched_at >= ?`,
        "kavita.example",
        0
      );
      assert.match(steps, /USING INDEX idx_better_edition_searched_recent/);
    } finally {
      db.close();
    }
  });

  test("forgetting a deleted copy finds its memory records through an index", () => {
    const db = upgradedDb();
    try {
      const steps = plan(
        db,
        "DELETE FROM better_edition_searched WHERE archive_path IN (?, ?)",
        "/library/one.cbz",
        "/library/two.cbz"
      );
      assert.match(steps, /USING INDEX idx_better_edition_searched_archive/);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Additive column & table migrations (versions 43, 45–50)
// ---------------------------------------------------------------------------

describe("column and table migrations", () => {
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
  const dropPageSizes = drop(
    "better_edition_finds",
    "page_width",
    "page_height"
  );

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
      const { sqlite, query } = upgradeFrom(version, undo, FINDS + rows);
      try {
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
      } finally {
        sqlite.close();
      }
    });

  test("the table of image fingerprints holds one row per gallery or archive after an upgrade", () => {
    const { sqlite, query } = upgradeFrom(
      46,
      "DROP TABLE image_fingerprints;",
      ""
    );
    try {
      const insert = query(
        `INSERT INTO image_fingerprints (source, item_id, version, fingerprints_json, used_at)
          VALUES (?, ?, 1, '{}', 1767225600000)`
      );
      insert.run("hitomi", "700");
      insert.run("nhentai", "700");
      assert.throws(
        () => insert.run("hitomi", "700"),
        /UNIQUE constraint failed/
      );
      const used = query(
        "EXPLAIN QUERY PLAN DELETE FROM image_fingerprints WHERE source <> 'library' AND used_at < 1"
      ).all();
      assert.match(JSON.stringify(used), /idx_image_fingerprints_used/);
    } finally {
      sqlite.close();
    }
  });

  test("upgrading adds the table of checked galleries, empty, and keeps the recorded tags", () => {
    const { sqlite, query } = upgradeFrom(
      50,
      "DROP TABLE gallery_editions;",
      `INSERT INTO gallery_tags (source, gallery_id, title, tags_json)
        VALUES ('hitomi', '100', 'Quiet Harbour', '[{"name":"tag 1","ns":null}]');`
    );
    try {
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
      assert.throws(
        () => insert.run("hitomi", "100"),
        /UNIQUE constraint failed/
      );
    } finally {
      sqlite.close();
    }
  });

  test("dismissals from before the choice existed keep hiding their gallery without a reason", () => {
    const { sqlite, query } = upgradeFrom(
      43,
      drop("dismissed_galleries", "reason"),
      `INSERT INTO dismissed_galleries (source, gallery_id, tags_json)
        VALUES ('hitomi', '1', '["elf"]');`
    );
    try {
      assert.deepEqual(
        query(
          "SELECT gallery_id, tags_json, reason FROM dismissed_galleries"
        ).all(),
        [{ gallery_id: "1", tags_json: '["elf"]', reason: null }]
      );
    } finally {
      sqlite.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Following, notifications, and seen-count migrations (10, 14, 27, 30)
// ---------------------------------------------------------------------------

function legacyTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE watched_searches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, query TEXT NOT NULL,
      last_checked_at TEXT, last_result_count INTEGER, last_results_json TEXT,
      last_new_count INTEGER, last_finds_at TEXT, last_attempted_at TEXT, last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (current_timestamp)
    );
    CREATE TABLE watched_search_seen (
      id INTEGER PRIMARY KEY AUTOINCREMENT, search_id INTEGER NOT NULL, source TEXT NOT NULL,
      gallery_id TEXT NOT NULL, first_seen_at TEXT NOT NULL DEFAULT (current_timestamp)
    );
    CREATE UNIQUE INDEX idx_watched_search_seen_unique ON watched_search_seen(search_id, source, gallery_id);
    CREATE TABLE watched_search_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT, search_id INTEGER NOT NULL, source TEXT NOT NULL,
      query TEXT NOT NULL, gallery_id TEXT NOT NULL, title TEXT NOT NULL, url TEXT, cover_url TEXT,
      page_count INTEGER, artists_json TEXT NOT NULL DEFAULT '[]', language TEXT, reviewed_at TEXT, found_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX idx_watched_search_new_unique ON watched_search_new(search_id, source, gallery_id);
    INSERT INTO watched_searches (id, source, query, last_checked_at, last_result_count, last_results_json, last_attempted_at, last_error)
      VALUES (10, 'hitomi', 'artist:duplicate', '2026-01-01T00:00:00.000Z', 1, '[]', '2026-01-01T00:00:00.000Z', NULL),
        (20, 'hitomi', 'artist:duplicate', '2026-02-01T00:00:00.000Z', 3, '[{"galleryId":"json-only","title":"JSON only","url":"https://gallery.test/json","pageCount":32}]', '2026-03-01T00:00:00.000Z', 'Legacy provider failure'),
        (30, 'nhentai', 'artist:unaffected', '2026-01-01T00:00:00.000Z', 1, NULL, NULL, NULL);
    INSERT INTO watched_search_seen (id, search_id, source, gallery_id, first_seen_at) VALUES
      (1, 10, 'hitomi', 'shared', '2026-02-01T00:00:00.000Z'),
      (2, 20, 'hitomi', 'shared', '2026-01-01T00:00:00.000Z'),
      (3, 20, 'hitomi', 'duplicate-only', '2026-01-01T00:00:00.000Z'),
      (4, 30, 'nhentai', 'unaffected', '2026-01-01T00:00:00.000Z');
    INSERT INTO watched_search_new (id, search_id, source, query, gallery_id, title, url, page_count, artists_json, found_at) VALUES
      (101, 10, 'hitomi', 'artist:duplicate', 'shared', 'Old shared title', 'https://gallery.test/shared', 24, '["Artist A"]', '2026-01-01T00:00:00.000Z'),
      (103, 20, 'hitomi', 'artist:duplicate', 'duplicate-only', 'Duplicate only', NULL, 18, '[]', '2026-02-01T00:00:00.000Z'),
      (104, 999, 'hitomi', 'artist:removed', 'shared', 'Removed watch history', NULL, NULL, '[]', '2026-02-01T00:00:00.000Z'),
      (105, 30, 'nhentai', 'artist:unaffected', 'unaffected', 'Unaffected find', NULL, 42, '[]', '2026-02-01T00:00:00.000Z');
    INSERT INTO watched_search_new (id, search_id, source, query, gallery_id, title, cover_url, artists_json, language, reviewed_at, found_at)
      VALUES (102, 20, 'hitomi', 'artist:duplicate', 'shared', 'Newest shared title', 'https://image.test/shared.jpg', '["Artist B"]', 'Japanese', '2026-03-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
  `);
}

describe("following migrations", () => {
  test("upgrading existing finds indexes History in page order and Inbox by watch", () => {
    const sqlite = new Database(":memory:");
    try {
      migrateSchema(sqlite);
      sqlite.exec(`
        DROP INDEX IF EXISTS idx_watched_search_new_history;
        DROP INDEX IF EXISTS idx_watched_search_new_watch_inbox;
        DELETE FROM schema_migrations WHERE version = 30;
        INSERT INTO watched_search_new (search_id, source, query, gallery_id, title, found_at, reviewed_at)
          VALUES (7, 'hitomi', 'artist:a', '1', 'First', '2026-01-01', '2026-01-02'),
                 (7, 'hitomi', 'artist:a', '2', 'Second', '2026-01-02', NULL);
      `);
      migrateSchema(sqlite);
      assert.deepEqual(
        sqlite
          .prepare(
            "SELECT gallery_id, reviewed_at FROM watched_search_new ORDER BY id"
          )
          .all(),
        [
          { gallery_id: "1", reviewed_at: "2026-01-02" },
          { gallery_id: "2", reviewed_at: null },
        ]
      );
      const history = plan(
        sqlite,
        "SELECT id, source, gallery_id FROM watched_search_new ORDER BY found_at DESC, id DESC LIMIT 12"
      );
      assert.match(history, /COVERING INDEX idx_watched_search_new_history/);
      assert.doesNotMatch(history, /TEMP B-TREE/);
      assert.match(
        plan(
          sqlite,
          "SELECT source, gallery_id FROM watched_search_new WHERE search_id = 7 AND reviewed_at IS NULL"
        ),
        /SEARCH .*idx_watched_search_new_watch_inbox/
      );
    } finally {
      sqlite.close();
    }
  });

  for (const stamped of [false, true]) {
    test(`${stamped ? "stamped-v9" : "versionless"} duplicate upgrade preserves canonical IDs, unioned seen IDs, finds, metadata and shared review`, () => {
      const sqlite = new Database(":memory:");
      try {
        legacyTables(sqlite);
        if (stamped) {
          createSchemaTables(sqlite);
          sqlite.exec(
            "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (current_timestamp))"
          );
          for (let version = 1; version <= 9; version++)
            sqlite
              .prepare("INSERT INTO schema_migrations(version) VALUES (?)")
              .run(version);
        }
        migrateSchema(sqlite);
        const watches = sqlite
          .prepare(
            "SELECT id, query, revision, last_checked_at, last_failed_at, last_error FROM watched_searches ORDER BY id"
          )
          .all();
        assert.deepEqual(watches, [
          {
            id: 10,
            query: "artist:duplicate",
            revision: 0,
            last_checked_at: "2026-02-01T00:00:00.000Z",
            last_failed_at: "2026-03-01T00:00:00.000Z",
            last_error: "Legacy provider failure",
          },
          {
            id: 30,
            query: "artist:unaffected",
            revision: 0,
            last_checked_at: "2026-01-01T00:00:00.000Z",
            last_failed_at: null,
            last_error: null,
          },
        ]);
        assert.deepEqual(
          sqlite
            .prepare(
              "SELECT gallery_id, first_seen_at FROM watched_search_seen WHERE search_id = 10 ORDER BY gallery_id"
            )
            .all(),
          [
            {
              gallery_id: "duplicate-only",
              first_seen_at: "2026-01-01T00:00:00.000Z",
            },
            {
              gallery_id: "shared",
              first_seen_at: "2026-01-01T00:00:00.000Z",
            },
          ]
        );
        assert.deepEqual(
          sqlite
            .prepare(
              "SELECT COUNT(*) AS n FROM watched_search_seen WHERE search_id = 20"
            )
            .get(),
          { n: 0 }
        );
        const shared = sqlite
          .prepare(
            "SELECT * FROM watched_search_new WHERE search_id = 10 AND gallery_id = 'shared'"
          )
          .get() as {
          id: number;
          title: string;
          url: string;
          cover_url: string;
          page_count: number;
          artists_json: string;
          language: string;
          reviewed_at: string;
          watch_label: string;
        };
        assert.equal(shared.id, 101);
        assert.equal(shared.title, "Newest shared title");
        assert.equal(shared.url, "https://gallery.test/shared");
        assert.equal(shared.cover_url, "https://image.test/shared.jpg");
        assert.equal(shared.page_count, 24);
        assert.deepEqual(JSON.parse(shared.artists_json).toSorted(), [
          "Artist A",
          "Artist B",
        ]);
        assert.equal(shared.language, "Japanese");
        assert.equal(shared.reviewed_at, "2026-03-01T00:00:00.000Z");
        assert.equal(shared.watch_label, "artist:duplicate");
        assert.equal(
          sqlite
            .prepare("SELECT id FROM watched_search_new WHERE id = 102")
            .get(),
          undefined
        );
        assert.deepEqual(
          sqlite
            .prepare("SELECT search_id FROM watched_search_new WHERE id = 103")
            .get(),
          { search_id: 10 }
        );
        assert.deepEqual(
          sqlite
            .prepare(
              "SELECT search_id, gallery_id, page_count, watch_label FROM watched_search_new WHERE id = 105"
            )
            .get(),
          {
            search_id: 30,
            gallery_id: "unaffected",
            page_count: 42,
            watch_label: "artist:unaffected",
          }
        );
        const removed = sqlite
          .prepare(
            "SELECT watch_label, reviewed_at FROM watched_search_new WHERE id = 104"
          )
          .get()!;
        assert.deepEqual(removed, {
          watch_label: "artist:removed",
          reviewed_at: "2026-03-01T00:00:00.000Z",
        });
        assert.deepEqual(
          sqlite
            .prepare(
              "SELECT search_id, title, page_count FROM watched_search_new WHERE gallery_id = 'json-only'"
            )
            .get(),
          { search_id: 10, title: "JSON only", page_count: 32 }
        );
        assert.throws(
          () =>
            sqlite
              .prepare(
                "INSERT INTO watched_searches(source, query) VALUES ('hitomi', 'artist:duplicate')"
              )
              .run(),
          /UNIQUE/
        );
        const before = sqlite
          .prepare("SELECT * FROM watched_search_new ORDER BY id")
          .all();
        migrateSchema(sqlite);
        assert.deepEqual(
          sqlite.prepare("SELECT * FROM watched_search_new ORDER BY id").all(),
          before
        );
      } finally {
        sqlite.close();
      }
    });
  }

  test("fresh bootstrap creates additive Following storage and unique identities without retired delivery storage", () => {
    const sqlite = new Database(":memory:");
    try {
      migrateSchema(sqlite);
      const id = sqlite
        .prepare(
          "INSERT INTO watched_searches(source, query) VALUES ('hitomi', 'artist:fresh')"
        )
        .run().lastInsertRowid;
      assert.deepEqual(
        sqlite
          .prepare(
            "SELECT display_name, paused_at, interval_minutes, revision, next_check_at, last_failed_at FROM watched_searches WHERE id = ?"
          )
          .get(id),
        {
          display_name: null,
          paused_at: null,
          interval_minutes: null,
          revision: 0,
          next_check_at: null,
          last_failed_at: null,
        }
      );
      assert.deepEqual(
        sqlite
          .prepare(
            "SELECT notification_mode FROM watched_searches WHERE id = ?"
          )
          .get(id),
        { notification_mode: "immediate" }
      );
      const indexes = sqlite
        .prepare("PRAGMA index_list('watched_searches')")
        .all() as { name: string; unique: number }[];
      assert.ok(
        indexes.some(
          (index) =>
            index.name === "idx_watched_searches_source_query" &&
            index.unique === 1
        )
      );
      assert.ok(
        indexes.some((index) => index.name === "idx_watched_searches_due")
      );
    } finally {
      sqlite.close();
    }
  });

  test("failed migration10 reconciliation is atomic and does not receive a version stamp", () => {
    const sqlite = new Database(":memory:");
    try {
      legacyTables(sqlite);
      createSchemaTables(sqlite);
      sqlite.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (current_timestamp));
        CREATE TRIGGER refuse_reconciliation BEFORE DELETE ON watched_searches BEGIN SELECT RAISE(ABORT, 'Fixture reconciliation failure'); END;`);
      for (let version = 1; version <= 9; version++)
        sqlite
          .prepare("INSERT INTO schema_migrations(version) VALUES (?)")
          .run(version);
      assert.throws(
        () => migrateSchema(sqlite),
        /Fixture reconciliation failure/
      );
      assert.equal(
        sqlite
          .prepare("SELECT version FROM schema_migrations WHERE version = 10")
          .get(),
        undefined
      );
      assert.deepEqual(
        sqlite.prepare("SELECT COUNT(*) AS n FROM watched_searches").get(),
        { n: 3 }
      );
      assert.deepEqual(
        sqlite.prepare("SELECT COUNT(*) AS n FROM watched_search_new").get(),
        { n: 5 }
      );
      const columns = sqlite
        .prepare("PRAGMA table_info(watched_searches)")
        .all() as { name: string }[];
      assert.equal(
        columns.some((column) => column.name === "revision"),
        false
      );
      sqlite.exec("DROP TRIGGER refuse_reconciliation");
      migrateSchema(sqlite);
      assert.deepEqual(
        sqlite.prepare("SELECT COUNT(*) AS n FROM watched_searches").get(),
        { n: 2 }
      );
    } finally {
      sqlite.close();
    }
  });

  test("legacy upgrade and persisted schedule/history remain intact after database close and reopen", (t) => {
    const dir = makeTempDir("htosho-following-migration-", t);
    const filename = path.join(dir, "htosho.db");
    let sqlite = new Database(filename);
    try {
      legacyTables(sqlite);
      migrateSchema(sqlite);
      sqlite
        .prepare(
          "UPDATE watched_searches SET display_name = ?, interval_minutes = ?, next_check_at = ?, revision = ? WHERE id = 10"
        )
        .run("Retained label", 60, "2026-11-16T13:00:00.000Z", 7);
      const history = sqlite
        .prepare("SELECT * FROM watched_search_new ORDER BY id")
        .all();
      sqlite.close();
      sqlite = new Database(filename);
      migrateSchema(sqlite);
      assert.deepEqual(
        sqlite
          .prepare(
            "SELECT display_name, interval_minutes, next_check_at, revision FROM watched_searches WHERE id = 10"
          )
          .get(),
        {
          display_name: "Retained label",
          interval_minutes: 60,
          next_check_at: "2026-11-16T13:00:00.000Z",
          revision: 7,
        }
      );
      assert.deepEqual(
        sqlite.prepare("SELECT * FROM watched_search_new ORDER BY id").all(),
        history
      );
      assert.deepEqual(
        sqlite
          .prepare(
            "SELECT COUNT(*) AS n FROM watched_search_seen WHERE search_id = 10"
          )
          .get(),
        { n: 2 }
      );
    } finally {
      sqlite.close();
    }
  });

  test("finds from before notifications were tracked count as already notified", () => {
    const db = new Database(":memory:");
    try {
      migrateSchema(db);
      db.exec(`DELETE FROM schema_migrations WHERE version = 14;
        ALTER TABLE watched_search_new DROP COLUMN notification_attempted_at;
        INSERT INTO watched_searches(id,source,query) VALUES (1,'hitomi','kept');
        INSERT INTO watched_search_new(search_id,source,query,gallery_id,title,found_at)
          VALUES(1,'hitomi','kept','old','Kept discovery','2026-01-01');`);
      migrateSchema(db);
      assert.deepEqual(
        db
          .prepare(
            "SELECT title, notification_attempted_at FROM watched_search_new"
          )
          .get(),
        { title: "Kept discovery", notification_attempted_at: "2026-01-01" }
      );
    } finally {
      db.close();
    }
  });

  test("upgrading backfills each watch's seen count from its seen galleries", () => {
    const db = new Database(":memory:");
    try {
      migrateSchema(db);
      db.exec(`
        DELETE FROM schema_migrations WHERE version >= 27;
        INSERT INTO watched_searches (id, source, query) VALUES
          (1, 'hitomi', 'artist:three'), (2, 'nhentai', 'artist:one'), (3, 'hitomi', 'artist:none');
        INSERT INTO watched_search_seen (search_id, source, gallery_id) VALUES
          (1, 'hitomi', 'a'), (1, 'hitomi', 'b'), (1, 'hitomi', 'c'),
          (2, 'nhentai', 'z');
      `);
      migrateSchema(db);
      assert.deepEqual(
        db
          .prepare("SELECT query, seen_count FROM watched_searches ORDER BY id")
          .all(),
        [
          { query: "artist:three", seen_count: 3 },
          { query: "artist:one", seen_count: 1 },
          { query: "artist:none", seen_count: 0 },
        ]
      );
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Schema cleanup & fresh-install fast path (migrations 16, 17, 52, 54)
// ---------------------------------------------------------------------------

describe("schema cleanup and fresh install", () => {
  test("upgrading removes Tasks of retired types with their logs and keeps the others", () => {
    const db = new Database(":memory:");
    try {
      migrateSchema(db);
      db.exec("DELETE FROM schema_migrations WHERE version = 52");
      const types = [
        "scan-library-gaps",
        "match-library",
        "clear-overrides",
        "scan-new",
      ];
      for (const [index, type] of types.entries()) {
        const id = index + 1;
        db.prepare("INSERT INTO jobs (id, type) VALUES (?, ?)").run(id, type);
        db.prepare(
          "INSERT INTO job_logs (job_id, level, message) VALUES (?, 'info', 'line')"
        ).run(id);
      }
      migrateSchema(db);
      assert.deepEqual(db.prepare("SELECT id, type FROM jobs").all(), [
        { id: 4, type: "scan-new" },
      ]);
      assert.deepEqual(db.prepare("SELECT job_id FROM job_logs").all(), [
        { job_id: 4 },
      ]);
    } finally {
      db.close();
    }
  });

  test("upgrading from v4.1/v4.2 databases without match_updates succeeds across index and table migrations", () => {
    for (const baseVersion of [16, 17]) {
      const db = new Database(":memory:");
      try {
        migrateSchema(db);
        db.exec("DROP TABLE match_updates");
        db.exec("DROP INDEX IF EXISTS idx_download_queue_claim");
        db.exec(
          "CREATE INDEX idx_download_queue_claim ON download_queue (status, id)"
        );
        db.exec(`DELETE FROM schema_migrations WHERE version > ${baseVersion}`);

        migrateSchema(db);

        const matchUpdatesTable = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'match_updates'"
          )
          .get();
        assert.ok(
          matchUpdatesTable,
          `match_updates table must exist after upgrading from migration ${baseVersion}`
        );
        const matchUpdatesIdx = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_match_updates_series'"
          )
          .get();
        assert.ok(
          matchUpdatesIdx,
          `idx_match_updates_series must exist after upgrading from migration ${baseVersion}`
        );
        const claimIdx = db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_download_queue_claim'"
          )
          .get() as { sql: string } | undefined;
        assert.match(
          claimIdx?.sql ?? "",
          /"priority" DESC/i,
          `idx_download_queue_claim must be rebuilt with priority DESC from migration ${baseVersion}`
        );
      } finally {
        db.close();
      }
    }
  });

  test("fresh databases stamp the latest schema directly without creating retired columns or tables", () => {
    const db = new Database(":memory:");
    try {
      migrateSchema(db);
      assert.equal(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'metadata_assets'"
          )
          .get(),
        undefined
      );
      const watchCols = new Set(
        (
          db.prepare("PRAGMA table_info(watched_searches)").all() as {
            name: string;
          }[]
        ).map((col) => col.name)
      );
      assert.equal(watchCols.has("seen_count"), false);
      assert.equal(watchCols.has("last_attempted_at"), false);
      const seriesCoverCols = (
        db.prepare("PRAGMA table_info(metadata_series_covers)").all() as {
          name: string;
        }[]
      ).map((col) => col.name);
      assert.deepEqual(seriesCoverCols, ["operation_id", "write_acknowledged"]);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Schema bootstrap, idempotency, and rollback on failure
// ---------------------------------------------------------------------------

describe("schema bootstrap and migration rollback", () => {
  test("schema bootstrap and legacy upgrades preserve data and apply once", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE jobs (id INTEGER PRIMARY KEY, type TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, progress_current INTEGER DEFAULT 0, progress_total INTEGER DEFAULT 0, result_json TEXT, error_message TEXT, created_at TEXT DEFAULT current_timestamp, started_at TEXT, finished_at TEXT)"
      );
      db.prepare(
        "INSERT INTO jobs (id,type,payload_json,status) VALUES (1,?,?,?)"
      ).run(
        "match-series",
        JSON.stringify({
          seriesIds: [42],
          context: { series: [{ id: 42, name: "Original" }] },
        }),
        "queued"
      );
      migrateSchema(db);
      const row = db
        .prepare("SELECT payload_json, state_json FROM jobs WHERE id=1")
        .get() as { payload_json: string; state_json: string };
      assert.deepEqual(JSON.parse(row.payload_json), { seriesIds: [42] });
      assert.equal(
        JSON.parse(row.state_json).context.series[0].name,
        "Original"
      );
      migrateSchema(db);
      assert.ok(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name='match_suggestions'"
          )
          .get()
      );
      assert.ok(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name='rejected_match_candidates'"
          )
          .get()
      );
      assert.equal(
        (db.prepare("SELECT count(*) AS n FROM jobs").get() as { n: number }).n,
        1
      );
      const columns = db.prepare("PRAGMA table_info(download_queue)").all() as {
        name: string;
      }[];
      assert.ok(
        ["retry_at", "retry_count", "attempt", "revision", "error_code"].every(
          (name) => columns.some((column) => column.name === name)
        )
      );
    } finally {
      db.close();
    }
  });

  test("failed schema migration rolls back changes and does not stamp its version", () => {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE download_queue (id INTEGER PRIMARY KEY)");
      assert.throws(() => migrateSchema(db));
      assert.equal(
        (
          db.prepare("SELECT count(*) AS n FROM schema_migrations").get() as {
            n: number;
          }
        ).n,
        0
      );
      assert.equal(
        db
          .prepare("SELECT name FROM sqlite_master WHERE name='series_matches'")
          .get(),
        undefined
      );
    } finally {
      db.close();
    }
  });
});
