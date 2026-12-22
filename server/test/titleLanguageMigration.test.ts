import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";
import type { SeriesMetadata } from "../src/providers/types.js";
import { readJson } from "./helpers/json.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-title-language-migration-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const dbFile = path.join(dataDir, "htosho.db");

const ROMAJI = "Sousou no Frieren";
const ENGLISH = "Frieren: Beyond Journey's End";
/** What an earlier version stored for a match: no title languages. */
const applied: SeriesMetadata = {
  providerId: "anilist",
  providerSeriesId: "1",
  title: ROMAJI,
  titleOptions: [ROMAJI, ENGLISH],
  genres: [],
  tags: [],
  writers: [],
  artists: [],
};

/** A database from before the title language setting, version 36. */
function writeOldDatabase(file: string): void {
  const old = new Database(file);
  migrateSchema(old);
  old.exec("DELETE FROM schema_migrations WHERE version >= 37");
  const store = old.prepare(
    "INSERT INTO key_value_store (key, value_json) VALUES (?, ?)"
  );
  store.run(
    "kavita",
    JSON.stringify({ baseUrl: "https://kavita.test", apiKey: "key" })
  );
  const match = old.prepare(
    `INSERT INTO series_matches
      (kavita_series_id, status, provider_id, provider_series_id, metadata_json)
      VALUES (?, 'matched', 'anilist', '1', ?)`
  );
  for (const id of [1, 2]) match.run(id, JSON.stringify(applied));
  old
    .prepare(
      "INSERT INTO library_overrides (library_id, priority_json, auto_match) VALUES (1, '[]', 0)"
    )
    .run();
  old.close();
}
writeOldDatabase(dbFile);

// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
const { getProvider } = await import("../src/providers/registry.js");
const { listMatchUpdates, refreshMatchedSeries } =
  await import("../src/services/matchRefresh.js");
initDb();

const provider = getProvider("anilist")!;
const { getSeriesMetadata } = provider;
const originalFetch = globalThis.fetch;
provider.getSeriesMetadata = async () => ({
  ...applied,
  titlesByLanguage: { english: ENGLISH, romaji: ROMAJI },
});
globalThis.fetch = (async (input) =>
  String(input).endsWith("/Library/libraries")
    ? Response.json([{ id: 1, name: "Manga", type: 0 }])
    : Response.json([
        { id: 1, libraryId: 1, name: ROMAJI },
        // The user left the title out when applying this one.
        { id: 2, libraryId: 1, name: ENGLISH },
      ])) as typeof fetch;
after(() => {
  globalThis.fetch = originalFetch;
  provider.getSeriesMetadata = getSeriesMetadata;
});

const proposed = async () => {
  await refreshMatchedSeries({ checkCancelled() {}, progress() {}, log() {} });
  return listMatchUpdates().flatMap((update) =>
    update.changes.map((change) => [update.seriesId, change.summary])
  );
};

test("an upgraded install keeps the provider's default title and proposes no title changes until the setting changes", async () => {
  const settings = await readJson(await api.request("/settings"));
  assert.equal(settings.titleLanguage, "provider");
  assert.deepEqual(await proposed(), []);

  const saved = await api.request("/settings/title-language", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ titleLanguage: "english" }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await proposed(), [[1, `Title: ${ENGLISH}`]]);
});

test("an upgraded install keeps existing library overrides following the global title language", async () => {
  const override = await readJson(await api.request("/libraries/1/override"));
  assert.equal(override.autoMatch, false);
  assert.equal(override.titleLanguage, null);
});

test("a database imported from an earlier filename keeps the provider's default title too", () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"])
    fs.rmSync(dbFile + suffix, { force: true });
  writeOldDatabase(path.join(dataDir, "kavisync.db"));
  initDb();
  const stored = getDb()
    .select()
    .from(schema.keyValueStore)
    .all()
    .find((row) => row.key === "titleLanguage");
  assert.equal(stored?.valueJson, JSON.stringify("provider"));
});
