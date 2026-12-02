import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-plain-title-migration-")
);
process.env.HTOSHO_DATA_DIR = dataDir;

// An installation from before plain-title choices were remembered: schema version 23.
const legacy = new Database(path.join(dataDir, "htosho.db"));
migrateSchema(legacy);
legacy.exec(
  "DROP TABLE series_plain_title_choices; DELETE FROM schema_migrations WHERE version >= 24"
);
legacy.close();

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb } = await import("../src/db/index.js");
const { setKavitaConnection } = await import("../src/services/settings.js");
const { hasPlainTitleChoice, rememberPlainTitleChoice } =
  await import("../src/services/titlePreferences.js");
initDb();
setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });

test("upgrading starts every series without a plain-title choice, and choices can be remembered and cleared", () => {
  assert.equal(hasPlainTitleChoice(42), false);
  rememberPlainTitleChoice(42, true);
  rememberPlainTitleChoice(42, true);
  assert.equal(hasPlainTitleChoice(42), true);
  assert.equal(hasPlainTitleChoice(43), false);
  rememberPlainTitleChoice(42, false);
  assert.equal(hasPlainTitleChoice(42), false);
});
