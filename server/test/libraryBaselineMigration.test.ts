import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import Database from "better-sqlite3";
import {
  fakeKavita,
  scanJob,
  type FakeLibraries,
} from "./helpers/scanKavita.js";

const dataDir = mkdtempSync(path.join(tmpdir(), "htosho-baseline-migration-"));
process.env.HTOSHO_DATA_DIR = dataDir;
// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { setKavitaConnection, setProviderSetting } =
  await import("../src/services/settings.js");
const { getProvider } = await import("../src/providers/registry.js");
const { runJob } = await import("../src/jobs/executor.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
Object.assign(kavitaScanTiming, { pollMs: 1, graceMs: 2 });

const connect = (server: string) =>
  setKavitaConnection({ baseUrl: `https://${server}.test`, apiKey: "key" });

const HOUR = 3_600_000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR);
/** Match rows get SQLite's own timestamp, Tasks an ISO one. */
const sqliteTime = (date: Date) =>
  date.toISOString().slice(0, 19).replace("T", " ");

function addScan(
  status: "completed" | "failed",
  hours: number,
  payload: { libraryId?: number; context?: { libraryId: number } } = {},
  context?: { libraryId: number }
) {
  getDb()
    .insert(schema.jobs)
    .values({
      type: "scan-new",
      status,
      payloadJson: JSON.stringify(payload),
      stateJson: JSON.stringify({ context }),
      finishedAt: hoursAgo(hours).toISOString(),
    })
    .run();
}
function addMatch(kavitaSeriesId: number, hours: number) {
  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId,
      status: "unmatched",
      createdAt: sqliteTime(hoursAgo(hours)),
    })
    .run();
}

const provider = getProvider("anilist")!;
const { search, getSeriesMetadata } = provider;
const originalFetch = globalThis.fetch;

before(() => {
  initDb();
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });

  connect("scanned-one-library");
  addScan("completed", 5, { libraryId: 1 });
  connect("never-scanned");
  addScan("failed", 5);
  addMatch(11, 6);
  connect("saved-empty");
  addScan("completed", 8, {}, { libraryId: 4 });
  connect("legacy-empty");
  addScan("completed", 8, { context: { libraryId: 5 } });
  connect("scanned");
  addScan("completed", 52, {}, { libraryId: 6 });
  addMatch(11, 50);
  addMatch(21, 10);
  addScan("completed", 49);
  addScan("completed", 9);
  // Library 3 arrived after the last scan; the user matched one series by hand.
  addMatch(31, 1);

  // Back to the schema from before baselines, version 34.
  closeDb();
  const sqlite = new Database(path.join(dataDir, "htosho.db"));
  sqlite.exec(`
    DROP TABLE library_baselines;
    DROP TABLE library_baseline_series;
    DELETE FROM schema_migrations WHERE version >= 35;
  `);
  sqlite.close();
  initDb();

  provider.search = async (title) => [
    { providerId: "anilist", providerSeriesId: title, title, type: "MANGA" },
  ];
  provider.getSeriesMetadata = async (id) => ({
    providerId: "anilist",
    providerSeriesId: id,
    title: id,
    description: "From the provider",
    genres: [],
    tags: [],
    writers: [],
    artists: [],
  });
});
after(() => {
  globalThis.fetch = originalFetch;
  Object.assign(provider, { search, getSeriesMetadata });
});

/** The series the first scan after the upgrade writes to. */
async function firstScan(server: string, libraries: FakeLibraries) {
  const kavita = fakeKavita(libraries);
  globalThis.fetch = kavita.fetch;
  connect(server);
  await runJob(scanJob(), () => {});
  return [...kavita.written].toSorted((a, b) => a - b);
}

test("upgrading keeps automatic matching in the libraries a completed scan covered", async () => {
  assert.deepEqual(
    await firstScan("scanned", {
      1: [11, 12],
      2: [21, 22],
      3: [31, 32],
      6: [61],
    }),
    [12, 22, 61],
    "library 3 was not there at the last scan, so it starts with a baseline"
  );
});

test("upgrading keeps automatic matching for a saved server's refreshed library only", async () => {
  assert.deepEqual(
    await firstScan("scanned-one-library", { 1: [11], 2: [21] }),
    [11]
  );
});

test("a connection without a completed scan starts with a baseline", async () => {
  assert.deepEqual(await firstScan("never-scanned", { 1: [11, 12] }), []);
});

test("a completed global scan of a previously empty single library covers its first addition on saved servers", async () => {
  assert.deepEqual(await firstScan("saved-empty", { 4: [41], 9: [91] }), [41]);
  assert.deepEqual(await firstScan("legacy-empty", { 5: [51], 9: [91] }), [51]);
});
