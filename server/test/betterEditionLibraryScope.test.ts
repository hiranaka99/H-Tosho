/**
 * A Better Edition Search over ticked Kavita libraries: which Owned Copies are
 * in scope, the queries they cause and the finds stored for them. Each test
 * has three Kavita libraries, every one a real folder of real archives.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { DoujinSource } from "../src/contracts/doujin.js";
import type { DoujinSearchResult } from "../src/downloader/types.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-library-scope-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { libraryScope, listBetterEditionFinds, runBetterEditionSearch } =
  await import("../src/services/betterEditionSearch.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const { setDownloaderSettings, setKavitaConnection, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();

const DOUJINSHI = 1,
  MAGAZINES = 2,
  MANGA = 3;
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
/** Each Kavita library's folder, by library ID, and the download directory. */
let folders: Record<number, string>;
let downloads = "";
/** The folders Kavita reports for each library; the local ones unless a test says otherwise. */
let kavitaFolders: Record<number, string>;
let kavitaReachable = true;
/** The queries each stand-in Doujin Provider received since the last `sent()`, in order. */
let received: Record<DoujinSource, string[]>;
/** What each stand-in answers a query with. */
let answers: Partial<
  Record<DoujinSource, (query: string) => DoujinSearchResult[]>
>;

interface ArchiveFields {
  title: string;
  artist: string;
  language?: string;
}

/** A real archive with ComicInfo metadata, in a library's folder or any other. */
function archive(
  folder: number | string,
  name: string,
  { title, artist, language = "en" }: ArchiveFields
): string {
  const dir = path.join(
    typeof folder === "number" ? folders[folder] : folder,
    "Sample Series"
  );
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          `<ComicInfo><Title>${title}</Title><Artist>${artist}</Artist><LanguageISO>${language}</LanguageISO></ComicInfo>`
        ),
      },
      ...Array.from({ length: 20 }, (_, index) => ({
        name: `${String(index + 1).padStart(3, "0")}.jpg`,
        data: Buffer.from("image"),
      })),
    ])
  );
  // The library scan is cached; a changed archive is only seen by a fresh one.
  invalidateDuplicateLibrary();
  return file;
}

/** A search result as a Doujin Provider's paged search returns it. */
function gallery(
  source: DoujinSource,
  galleryId: string,
  title: string,
  artist = "Sample Artist"
): DoujinSearchResult {
  return {
    source,
    galleryId,
    title,
    artists: [artist],
    language: "english",
    pageCount: 20,
    tags: [],
    coverUrl: `https://covers.example/${source}/${galleryId}.jpg`,
    url: `https://${source}.example/g/${galleryId}`,
  };
}

const search = (
  libraryIds: number[],
  options: Partial<Parameters<typeof runBetterEditionSearch>[0]> = {}
) =>
  runBetterEditionSearch({
    scope: libraryScope(libraryIds),
    log: () => {},
    ...options,
  });

/** The queries received since the last call, per Doujin Provider. */
function sent(): Record<DoujinSource, string[]> {
  const queries = received;
  received = { hitomi: [], nhentai: [], ehentai: [] };
  return queries;
}

const nhentai = (artist: string, language = "english") =>
  `artist:"${artist}" uncensored language:"${language}"`;
const hitomi = (artist: string, language = "english") =>
  `artist:${artist} uncensored or decensored language:${language}`;

const inOrder = (values: string[]) =>
  values.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
/** Each listed find's gallery ID with the archives of the Owned Copies it improves on. */
const findsWithCopies = () =>
  Object.fromEntries(
    listBetterEditionFinds().map((find) => [
      find.galleryId,
      inOrder(find.ownedCopies.map((copy) => copy.path ?? "")),
    ])
  );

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
  folders = {
    [DOUJINSHI]: fs.mkdtempSync(path.join(dataDir, "doujinshi-")),
    [MAGAZINES]: fs.mkdtempSync(path.join(dataDir, "magazines-")),
    [MANGA]: fs.mkdtempSync(path.join(dataDir, "manga-")),
  };
  kavitaFolders = { ...folders };
  downloads = fs.mkdtempSync(path.join(dataDir, "downloads-"));
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: downloads,
  });
  kavitaReachable = true;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (!kavitaReachable) return new Response("down", { status: 500 });
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        {
          id: DOUJINSHI,
          name: "Doujinshi",
          type: 0,
          folders: [kavitaFolders[DOUJINSHI]],
        },
        {
          id: MAGAZINES,
          name: "Magazines",
          type: 0,
          folders: [kavitaFolders[MAGAZINES]],
        },
        { id: MANGA, name: "Manga", type: 0, folders: [kavitaFolders[MANGA]] },
      ]);
    throw new Error(`Unexpected network request: ${url}`);
  };
  received = { hitomi: [], nhentai: [], ehentai: [] };
  answers = {};
  for (const source of ["hitomi", "nhentai", "ehentai"] as const)
    doujinProviders[source] = {
      ...originalProviders[source],
      async getGallery() {
        throw new Error("A Better Edition Search fetches no gallery page");
      },
      async search() {
        throw new Error("A Better Edition Search uses the paged search");
      },
      async searchPage(query, offset, limit) {
        received[source].push(query);
        const all = answers[source]?.(query) ?? [];
        return { items: all.slice(offset, offset + limit), total: all.length };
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

test("one search covers every ticked library and asks about an artist once, however many of them hold their copies", async () => {
  const lantern = archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  const harbour = archive(MAGAZINES, "harbour.cbz", {
    title: "Harbour Lights",
    artist: "Sample Artist",
  });
  archive(MAGAZINES, "meadow.cbz", {
    title: "Quiet Meadow",
    artist: "Other Artist",
  });
  answers.hitomi = (query) =>
    query.includes("sample_artist")
      ? [
          gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
          gallery("hitomi", "502", "Harbour Lights [Uncensored]"),
        ]
      : [];

  const summary = await search([DOUJINSHI, MAGAZINES]);

  assert.deepEqual(sent(), {
    hitomi: [hitomi("other_artist"), hitomi("sample_artist")],
    nhentai: [nhentai("Other Artist"), nhentai("Sample Artist")],
    ehentai: [],
  });
  assert.deepEqual(findsWithCopies(), { 501: [lantern], 502: [harbour] });
  assert.equal(summary.newFinds, 2);
});

test("a copy in a library that is not ticked is not searched for, and no find is stored for it", async () => {
  archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  // The same artist has another work in a library left out, and that library has an artist of its own.
  archive(MANGA, "harbour.cbz", {
    title: "Harbour Lights",
    artist: "Sample Artist",
  });
  archive(MANGA, "meadow.cbz", {
    title: "Quiet Meadow",
    artist: "Other Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "502", "Harbour Lights [Uncensored]"),
    gallery("hitomi", "503", "Quiet Meadow [Uncensored]", "Other Artist"),
  ];

  const summary = await search([DOUJINSHI]);

  assert.deepEqual(sent(), {
    hitomi: [hitomi("sample_artist")],
    nhentai: [nhentai("Sample Artist")],
    ehentai: [],
  });
  assert.deepEqual(findsWithCopies(), {});
  assert.equal(summary.newFinds, 0);
});

test("a find names only the Owned Copies in the ticked libraries, until a later search covers the others", async () => {
  const ticked = archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  const leftOut = archive(MANGA, "lantern (magazine scan).cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];

  await search([DOUJINSHI]);

  assert.deepEqual(findsWithCopies(), { 501: [ticked] });

  // Searching the other library adds its copy; the first one stays named.
  const second = await search([MANGA]);

  assert.deepEqual(findsWithCopies(), { 501: inOrder([ticked, leftOut]) });
  assert.equal(second.newFinds, 0);
});

test("a copy outside every library folder is not searched for", async () => {
  archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  // Downloaded, and not moved into a library yet.
  archive(downloads, "meadow.cbz", {
    title: "Quiet Meadow",
    artist: "Other Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "503", "Quiet Meadow [Uncensored]", "Other Artist"),
  ];

  await search([DOUJINSHI, MAGAZINES, MANGA]);

  assert.deepEqual(sent(), {
    hitomi: [hitomi("sample_artist")],
    nhentai: [nhentai("Sample Artist")],
    ehentai: [],
  });
  assert.deepEqual(findsWithCopies(), {});
});

test("a second search of the same libraries skips what was searched, and search everything again does not", async () => {
  archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive(MAGAZINES, "meadow.cbz", {
    title: "Quiet Meadow",
    artist: "Other Artist",
  });
  const everyQuery = {
    hitomi: [hitomi("other_artist"), hitomi("sample_artist")],
    nhentai: [nhentai("Other Artist"), nhentai("Sample Artist")],
    ehentai: [],
  };
  await search([DOUJINSHI, MAGAZINES]);
  assert.deepEqual(sent(), everyQuery);

  const second = await search([DOUJINSHI, MAGAZINES]);

  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });
  assert.deepEqual(
    second.providers.map((provider) => provider.artistsRecentlySearched),
    [2, 2]
  );

  await search([DOUJINSHI, MAGAZINES], { searchEverythingAgain: true });

  assert.deepEqual(sent(), everyQuery);
});

test("library folders are found through the library path mappings", async () => {
  const lantern = archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive(MANGA, "meadow.cbz", {
    title: "Quiet Meadow",
    artist: "Other Artist",
  });
  // Kavita runs in a container and names the folders its own way.
  kavitaFolders = {
    [DOUJINSHI]: "/media/doujinshi",
    [MAGAZINES]: "/media/magazines",
    [MANGA]: "/media/manga",
  };
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: downloads,
    libraryPathMappings: [DOUJINSHI, MAGAZINES, MANGA].map((id) => ({
      kavitaPath: kavitaFolders[id],
      localPath: folders[id],
    })),
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];

  await search([DOUJINSHI]);

  assert.deepEqual(sent().hitomi, [hitomi("sample_artist")]);
  assert.deepEqual(findsWithCopies(), { 501: [lantern] });
});

test("the search fails with a plain reason when Kavita is unreachable", async () => {
  archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  kavitaReachable = false;

  await assert.rejects(
    search([DOUJINSHI]),
    /^Error: Kavita did not answer, so the libraries' folders could not be found\. Check that Kavita is running, then start the search again\./
  );
  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });
});

test("a ticked library that Kavita no longer has is left out, and a search with none left says so", async () => {
  archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });

  await search([DOUJINSHI, 99]);

  assert.deepEqual(sent().hitomi, [hitomi("sample_artist")]);

  await assert.rejects(search([99]), {
    message:
      "None of the ticked libraries exist in Kavita any more. Tick the libraries to search in Discover, under Better editions, then start the search again.",
  });
  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });
});
