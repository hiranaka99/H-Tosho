import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-finds-migration-")
);
process.env.HTOSHO_DATA_DIR = dataDir;

// An installation from before Better Edition Search stored its finds: schema version 24.
const legacy = new Database(path.join(dataDir, "htosho.db"));
migrateSchema(legacy);
legacy.exec(
  "DROP TABLE better_edition_finds; DELETE FROM schema_migrations WHERE version >= 25"
);
legacy.close();

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb } = await import("../src/db/index.js");
const { setKavitaConnection } = await import("../src/services/settings.js");
const { listBetterEditionFinds } =
  await import("../src/services/betterEditionSearch.js");
initDb();
setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });

test("upgrading starts with no Better Edition finds, ready to store them", async () => {
  assert.deepEqual(await listBetterEditionFinds(), []);
});
