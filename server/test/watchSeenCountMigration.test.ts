import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-watch-seen-count-migration-")
);
process.env.HTOSHO_DATA_DIR = dataDir;

// An installation from before watches kept their seen count: schema version 26,
// with seen galleries recorded for two of its three watches.
const legacy = new Database(path.join(dataDir, "htosho.db"));
migrateSchema(legacy);
legacy.exec(`
  ALTER TABLE watched_searches DROP COLUMN seen_count;
  DELETE FROM schema_migrations WHERE version >= 27;
  INSERT INTO watched_searches (id, source, query) VALUES
    (1, 'hitomi', 'artist:three'), (2, 'nhentai', 'artist:one'), (3, 'hitomi', 'artist:none');
  INSERT INTO watched_search_seen (search_id, source, gallery_id) VALUES
    (1, 'hitomi', 'a'), (1, 'hitomi', 'b'), (1, 'hitomi', 'c'),
    (2, 'nhentai', 'z');
`);
legacy.close();

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { closeDb, initDb } = await import("../src/db/index.js");
const { listWatchedSearches } =
  await import("../src/services/watchedSearches.js");
initDb();
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("upgrading backfills each watch's seen count from its seen galleries", () => {
  assert.deepEqual(
    listWatchedSearches().map((watch) => [watch.query, watch.seenCount]),
    [
      ["artist:three", 3],
      ["artist:one", 1],
      ["artist:none", 0],
    ]
  );
});

test("a fresh database starts its watches with no seen galleries", () => {
  const fresh = new Database(":memory:");
  migrateSchema(fresh);
  fresh
    .prepare("INSERT INTO watched_searches (source, query) VALUES (?, ?)")
    .run("hitomi", "artist:new");
  assert.deepEqual(
    fresh.prepare("SELECT seen_count FROM watched_searches").get(),
    { seen_count: 0 }
  );
  fresh.close();
});
