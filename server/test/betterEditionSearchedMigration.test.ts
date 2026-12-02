import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-searched-migration-")
);
process.env.HTOSHO_DATA_DIR = dataDir;

// An installation from before Better Edition Search remembered what it searched: schema version 25.
const legacy = new Database(path.join(dataDir, "htosho.db"));
migrateSchema(legacy);
legacy.exec(
  "DROP TABLE better_edition_searched; DELETE FROM schema_migrations WHERE version >= 26"
);
legacy.close();

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { closeDb, initDb } = await import("../src/db/index.js");
const { setDownloaderSettings, setKavitaConnection, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { runBetterEditionSearch } =
  await import("../src/services/betterEditionSearch.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();
setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });

const originalProviders = { ...doujinProviders };
/** A search over every archive the library scan reads, honouring the memory. */
const search = () =>
  runBetterEditionSearch({
    scope: { honoursMemory: true, resolve: async () => () => true },
    log: () => {},
  });
after(() => {
  Object.assign(doujinProviders, originalProviders);
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("upgrading starts with nothing remembered, and a search remembers what it searched", async () => {
  const library = fs.mkdtempSync(path.join(dataDir, "library-"));
  fs.writeFileSync(
    path.join(library, "one.cbz"),
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          "<ComicInfo><Title>Work One</Title><Artist>Artist One</Artist><LanguageISO>en</LanguageISO></ComicInfo>"
        ),
      },
      { name: "001.jpg", data: Buffer.from("image") },
    ])
  );
  // The download directory is one of the folders the library scan reads.
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: library });
  let queries = 0;
  for (const source of ["hitomi", "nhentai"] as const)
    doujinProviders[source] = {
      ...originalProviders[source],
      async searchPage() {
        queries++;
        return { items: [], total: 0 };
      },
    };

  await search();
  assert.equal(queries, 2, "nothing was remembered, so each provider is asked");

  await search();
  assert.equal(queries, 2, "the copy was searched a moment ago");
});
