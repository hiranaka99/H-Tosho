/**
 * A Better Edition Search's nHentai lane against the real nHentai adapter,
 * with nHentai and Kavita answered by a stand-in `fetch` (no network). An
 * artist's query reads only the result pages up to the 100-result limit,
 * and still says when the artist has more.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-nhentai-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { listBetterEditionFinds, runBetterEditionSearch, seriesScope } =
  await import("../src/services/betterEditionSearch.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const { setDownloaderSettings, setKavitaConnection, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { nhentaiRateLimits } = await import("../src/downloader/nhentai.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();

const SERIES_ID = 42;
const PER_PAGE = 25;
const ARTIST = {
  id: 7200,
  type: "artist",
  name: "prolific artist",
  slug: "prolific-artist",
};
const ENGLISH = {
  id: 7160,
  type: "language",
  name: "english",
  slug: "english",
};
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
let libraryRoot = "";
let seriesDir = "";
/** How many result pages nHentai has for the artist's query. */
let resultPages = 0;
/** The result pages nHentai was asked for, in order. */
let pagesRead: number[];

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** One page of nHentai search results by the artist; the reported total is null, as nHentai's schema allows. */
function resultPage(page: number) {
  return {
    result: Array.from({ length: PER_PAGE }, (_, index) => {
      const id = 800_000 + page * PER_PAGE + index;
      return {
        id,
        english_title:
          id === 800_000 + 2 * PER_PAGE
            ? "The Lantern Keeper [Uncensored]"
            : `Unrelated Work ${id}`,
        thumbnail: `galleries/m${id}/thumb.webp`,
        num_pages: 20,
        tag_ids: [ARTIST.id, ENGLISH.id],
      };
    }),
    num_pages: resultPages,
    per_page: PER_PAGE,
    total: null,
  };
}

/** A censored copy by the artist, with ComicInfo metadata, in the searched series. */
function archive(name: string, title: string): void {
  const xml = `<Title>${title}</Title><Artist>Prolific Artist</Artist><LanguageISO>en</LanguageISO>`;
  fs.writeFileSync(
    path.join(seriesDir, name),
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(`<ComicInfo>${xml}</ComicInfo>`),
      },
      ...Array.from({ length: 20 }, (_, index) => ({
        name: `${String(index + 1).padStart(3, "0")}.jpg`,
        data: Buffer.from("image"),
      })),
    ])
  );
}

const run = () =>
  runBetterEditionSearch({ scope: seriesScope(SERIES_ID), log: () => {} });

const nhentaiSummary = (summary: Awaited<ReturnType<typeof run>>) =>
  summary.providers.find((provider) => provider.source === "nhentai");

beforeEach(() => {
  for (const table of [
    schema.downloadQueue,
    schema.ownedGalleries,
    schema.galleryTags,
    schema.keyValueStore,
    schema.betterEditionFinds,
    schema.betterEditionSearched,
  ])
    getDb().delete(table).run();
  // Reopening drops in-memory duplicate state, as a restart would.
  closeDb();
  for (const cls of [
    "search",
    "listing",
    "gallery",
    "tags",
    "suggest",
  ] as const) {
    nhentaiRateLimits.intervalMs[cls] = 0;
    nhentaiRateLimits.anonIntervalMs[cls] = 0;
  }
  nhentaiRateLimits.backoffBaseMs = 1;
  nhentaiRateLimits.minAnyGapMs = 0;
  libraryRoot = fs.mkdtempSync(path.join(dataDir, "library-"));
  seriesDir = path.join(libraryRoot, "Sample Series");
  fs.mkdirSync(seriesDir);
  archive("lantern.cbz", "The Lantern Keeper");
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: fs.mkdtempSync(path.join(dataDir, "downloads-")),
  });
  pagesRead = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String(input));
    if (url.hostname === "kavita.example") {
      if (url.pathname === "/api/Library/libraries")
        return json([
          { id: 1, name: "Doujinshi", type: 0, folders: [libraryRoot] },
        ]);
      if (url.pathname === `/api/Series/${SERIES_ID}`)
        return json({
          id: SERIES_ID,
          libraryId: 1,
          name: "Sample Series",
          folderPath: seriesDir,
        });
    }
    if (url.pathname === "/api/v2/cdn")
      return json({
        image_servers: ["https://i1.nhentai.net"],
        thumb_servers: ["https://t1.nhentai.net"],
      });
    if (url.pathname === "/api/v2/tags/ids") return json([ARTIST, ENGLISH]);
    if (url.pathname === "/api/v2/search") {
      const page = Number(url.searchParams.get("page"));
      pagesRead.push(page);
      return json(resultPage(page));
    }
    throw new Error(`Unexpected network request: ${String(input)}`);
  }) as typeof fetch;
  // Only the nHentai lane is under test; the other Doujin Providers find nothing.
  for (const source of ["hitomi", "ehentai"] as const)
    doujinProviders[source] = {
      ...originalProviders[source],
      // No images to compare: these tests are about the queries.
      getSmallPages: undefined,
      async searchPage() {
        return { items: [], total: 0 };
      },
    };
  invalidateDuplicateLibrary();
});
afterEach(() => {
  Object.assign(doujinProviders, originalProviders);
  globalThis.fetch = originalFetch;
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("an artist with more than 100 nHentai results reads only the pages up to 100 and is named in the summary", async () => {
  resultPages = 8;

  const summary = await run();

  assert.deepEqual(
    pagesRead,
    [1, 2, 3, 4],
    "the last result page is not read just to count the results"
  );
  assert.deepEqual(nhentaiSummary(summary), {
    source: "nhentai",
    artistsSearched: 1,
    limitReached: ["Prolific Artist"],
  });
  assert.deepEqual(
    (await listBetterEditionFinds()).map((find) => find.galleryId),
    [String(800_000 + 2 * PER_PAGE)]
  );
});

test("an artist with exactly 100 nHentai results is not named as cut short", async () => {
  resultPages = 4;

  const summary = await run();

  assert.deepEqual(
    pagesRead.toSorted((a, b) => a - b),
    [1, 2, 3, 4]
  );
  assert.deepEqual(nhentaiSummary(summary), {
    source: "nhentai",
    artistsSearched: 1,
    limitReached: [],
  });
});
