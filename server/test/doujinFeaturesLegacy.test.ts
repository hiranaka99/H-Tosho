import assert from "node:assert/strict";
import { mkdtempSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";

const dir = mkdtempSync(path.join(tmpdir(), "htosho-legacy-account-"));
process.env.HTOSHO_DATA_DIR = dir;
const { initDb, closeDb, getDb, schema } = await import("../src/db/index.js");

for (const state of [undefined, "off", "unanswered"])
  test(
    "importing a legacy account preserves " + (state ?? "pre-setting access"),
    () => {
      const legacy = new Database(path.join(dir, "h-tosho.db"));
      legacy.exec(
        "CREATE TABLE key_value_store (key TEXT PRIMARY KEY,value_json TEXT NOT NULL)"
      );
      const insert = legacy.prepare("INSERT INTO key_value_store VALUES (?,?)");
      insert.run(
        "app-auth",
        JSON.stringify({
          username: "owner",
          salt: "salt",
          passwordHash: "hash",
        })
      );
      if (state) insert.run("doujinFeatures", JSON.stringify(state));
      legacy.close();
      initDb();
      const rows = getDb().select().from(schema.keyValueStore).all();
      closeDb();
      renameSync(
        path.join(dir, "htosho.db"),
        path.join(dir, (state ?? "before") + ".db")
      );
      assert.ok(rows.some((row) => row.key === "app-auth"));
      assert.equal(
        rows.find((row) => row.key === "doujinFeatures")?.valueJson,
        JSON.stringify(state ?? "on")
      );
    }
  );
