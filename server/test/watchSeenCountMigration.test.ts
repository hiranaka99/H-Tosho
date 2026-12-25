import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { migrateSchema } from "../src/db/migrations.js";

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

const { getDb, initDb } = await import("../src/db/index.js");
initDb();

test("upgrading backfills each watch's seen count from its seen galleries", () => {
  assert.deepEqual(
    getDb().values(sql`SELECT query, seen_count FROM watched_searches`),
    [
      ["artist:three", 3],
      ["artist:one", 1],
      ["artist:none", 0],
    ]
  );
});
