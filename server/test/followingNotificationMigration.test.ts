import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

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
