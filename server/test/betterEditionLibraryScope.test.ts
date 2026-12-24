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
import { parseJobCommand } from "../src/contracts/jobs.js";
import type { DoujinSearchResult } from "../src/downloader/types.js";
import { readJson } from "./helpers/json.js";
import { settledTask } from "./helpers/waiting.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-library-scope-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { libraryScope, listBetterEditionFinds, runBetterEditionSearch } =
  await import("../src/services/betterEditionSearch.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const {
  setDownloaderSettings,
  setKavitaConnection,
  DEFAULT_DOWNLOADER,
  setDoujinFeatures,
} = await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { runJob } = await import("../src/jobs/executor.js");
const { api } = await import("../src/routes/api.js");
initDb();
jobQueue.registerHandler(runJob);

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

/** Start the Task through the Better editions route and wait for it to settle. */
async function searchAsTask(command: Record<string, unknown>) {
  const response = await api.request("/doujin/better-editions/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  });
  assert.equal(response.status, 202, await response.clone().text());
  const { id } = await readJson(response);
  return settledTask(() => jobQueue.get(id));
}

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
const findsWithCopies = async () =>
  Object.fromEntries(
    (await listBetterEditionFinds()).map((find) => [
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
    schema.jobs,
    schema.jobLogs,
  ])
    getDb().delete(table).run();
  // Reopening drops in-memory duplicate state, as a restart would.
  closeDb();
  setDoujinFeatures(true);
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
      // No images to compare: these tests are about the queries.
      getSmallPages: undefined,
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
  assert.deepEqual(await findsWithCopies(), { 501: [lantern], 502: [harbour] });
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
  assert.deepEqual(await findsWithCopies(), {});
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

  assert.deepEqual(await findsWithCopies(), { 501: [ticked] });

  // Searching the other library adds its copy; the first one stays named.
  const second = await search([MANGA]);

  assert.deepEqual(await findsWithCopies(), {
    501: inOrder([ticked, leftOut]),
  });
  assert.equal(second.newFinds, 0);
});

/** Put one library's folder inside another's, as Kavita reports them from now on. */
function nest(inner: number, outer: number): void {
  folders[inner] = path.join(folders[outer], "Nested");
  kavitaFolders[inner] = folders[inner];
}

test("a copy in an unticked library whose folder lies inside a ticked library's folder is not searched for, and no find is stored for it", async () => {
  nest(MANGA, DOUJINSHI);
  archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive(MANGA, "meadow.cbz", {
    title: "Quiet Meadow",
    artist: "Other Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "503", "Quiet Meadow [Uncensored]", "Other Artist"),
  ];

  const summary = await search([DOUJINSHI]);

  assert.deepEqual(sent(), {
    hitomi: [hitomi("sample_artist")],
    nhentai: [nhentai("Sample Artist")],
    ehentai: [],
  });
  assert.deepEqual(await findsWithCopies(), {});
  assert.equal(summary.newFinds, 0);
});

test("a copy in a ticked library whose folder lies inside an unticked library's folder is searched for, and the unticked library's own copies are not", async () => {
  nest(MANGA, DOUJINSHI);
  archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  const meadow = archive(MANGA, "meadow.cbz", {
    title: "Quiet Meadow",
    artist: "Other Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
    gallery("hitomi", "503", "Quiet Meadow [Uncensored]", "Other Artist"),
  ];

  await search([MANGA]);

  assert.deepEqual(sent(), {
    hitomi: [hitomi("other_artist")],
    nhentai: [nhentai("Other Artist")],
    ehentai: [],
  });
  assert.deepEqual(await findsWithCopies(), { 503: [meadow] });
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
  assert.deepEqual(await findsWithCopies(), {});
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
  assert.deepEqual(await findsWithCopies(), { 501: [lantern] });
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

  const log: string[] = [];
  await search([DOUJINSHI, MAGAZINES, 99], {
    log: (_level, message) => log.push(message),
  });

  assert.deepEqual(sent().hitomi, [hitomi("sample_artist")]);
  // The Task log says which libraries the search covers.
  assert.deepEqual(log.slice(0, 2), [
    "Searching 2 libraries: Doujinshi, Magazines",
    "1 ticked library is no longer in Kavita and was left out",
  ]);

  await assert.rejects(search([99]), {
    message:
      "None of the ticked libraries exist in Kavita any more. Tick the libraries to search in Discover, under Better editions, then start the search again.",
  });
  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });
});

test("one Task searches every ticked library, skips what it searched before, and searches everything again when told to", async () => {
  archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive(MAGAZINES, "harbour.cbz", {
    title: "Harbour Lights",
    artist: "Sample Artist",
  });
  archive(MANGA, "meadow.cbz", {
    title: "Quiet Meadow",
    artist: "Other Artist",
  });
  answers.nhentai = () => [
    gallery("nhentai", "701", "The Lantern Keeper [Uncensored]"),
    gallery("nhentai", "702", "Harbour Lights [Uncensored]"),
  ];
  const oneQueryEach = {
    hitomi: [hitomi("sample_artist")],
    nhentai: [nhentai("Sample Artist")],
    ehentai: [],
  };

  const first = await searchAsTask({ libraryIds: [DOUJINSHI, MAGAZINES] });

  assert.equal(first.status, "completed", first.errorMessage ?? "");
  assert.deepEqual(first.result, {
    providers: [
      { source: "hitomi", artistsSearched: 1, limitReached: [] },
      { source: "nhentai", artistsSearched: 1, limitReached: [] },
    ],
    skipped: [{ source: "ehentai", reason: "no E-Hentai account is saved" }],
    newFinds: 2,
    missingMetadata: 0,
  });
  assert.deepEqual(sent(), oneQueryEach);

  const second = await searchAsTask({ libraryIds: [DOUJINSHI, MAGAZINES] });

  assert.equal(second.status, "completed", second.errorMessage ?? "");
  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });

  await searchAsTask({
    libraryIds: [DOUJINSHI, MAGAZINES],
    searchEverythingAgain: true,
  });

  assert.deepEqual(sent(), oneQueryEach);
});

test("the Task command names libraries or one series, never both and never neither", () => {
  assert.deepEqual(
    parseJobCommand("find-better-editions", { libraryIds: [2, 1, 2] }),
    { type: "find-better-editions", payload: { libraryIds: [2, 1] } }
  );
  assert.deepEqual(
    parseJobCommand("find-better-editions", {
      libraryIds: [1],
      searchEverythingAgain: true,
    }).payload,
    { libraryIds: [1], searchEverythingAgain: true }
  );
  for (const [command, reason] of [
    [{}, "seriesId or libraryIds required"],
    [{ libraryIds: [] }, "libraryIds must contain 1–200 positive integers"],
    [{ libraryIds: [0] }, "libraryIds must contain 1–200 positive integers"],
    [{ libraryIds: ["1"] }, "libraryIds must contain 1–200 positive integers"],
    [{ libraryIds: 1 }, "libraryIds must contain 1–200 positive integers"],
    [
      { libraryIds: Array.from({ length: 201 }, (_, index) => index + 1) },
      "libraryIds must contain 1–200 positive integers",
    ],
    [
      { libraryIds: [1], seriesId: 42 },
      "Name one series or the libraries to search, not both",
    ],
  ] as const)
    assert.throws(
      () => parseJobCommand("find-better-editions", command),
      { message: reason },
      JSON.stringify(command)
    );
});

test("stored finds are still listed while Kavita is unreachable, and a search is still accepted as a Task that says why it failed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  archive(DOUJINSHI, "lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];
  await search([DOUJINSHI]);
  kavitaReachable = false;
  // Past the 30 seconds Kavita's library list is reused for.
  t.mock.timers.tick(30_000);

  const list = await readJson(await api.request("/doujin/better-editions"));

  assert.equal(list.total, 1);
  assert.equal(list.items[0].galleryId, "501");
  assert.equal(list.items[0].ownedCopies[0].title, "The Lantern Keeper");

  const failed = await searchAsTask({ libraryIds: [DOUJINSHI] });

  assert.equal(failed.status, "failed");
  assert.match(
    failed.errorMessage ?? "",
    /^Kavita did not answer, so the libraries' folders could not be found\./
  );
  assert.equal(
    (await readJson(await api.request("/doujin/better-editions"))).total,
    1
  );
});

test("finding which library each archive is in asks the disk about folders, not about every archive", async (t) => {
  const ARCHIVES = 60;
  for (let index = 0; index < ARCHIVES; index++)
    archive(DOUJINSHI, `work-${index}.cbz`, {
      title: `Work Number ${index}`,
      artist: `Artist ${index % 4}`,
    });
  archive(MANGA, "elsewhere.cbz", {
    title: "Work Elsewhere",
    artist: "Unticked Artist",
  });
  const resolved = t.mock.method(fs, "realpathSync");
  const examined = t.mock.method(fs, "lstatSync");
  const exists = t.mock.method(fs, "existsSync");
  const asyncStats = t.mock.method(fs.promises, "lstat");

  await search([DOUJINSHI]);

  // Every archive was still placed in its library.
  assert.deepEqual(
    sent().nhentai,
    [0, 1, 2, 3].map((n) => nhentai(`Artist ${n}`))
  );
  assert.equal(
    resolved.mock.callCount() +
      examined.mock.callCount() +
      exists.mock.callCount(),
    0
  );
  assert.equal(
    asyncStats.mock.calls.filter(
      ({ arguments: [folder] }) =>
        folder === path.join(folders[DOUJINSHI], "Sample Series")
    ).length,
    1
  );
});

test("an archive in a folder that is a link into a ticked library belongs to that library", async (t) => {
  const target = path.join(folders[DOUJINSHI], "Linked Series");
  fs.mkdirSync(path.join(target, "deeper"), { recursive: true });
  fs.writeFileSync(path.join(target, "a.cbz"), "");
  fs.writeFileSync(path.join(target, "deeper", "b.cbz"), "");
  const outside = fs.mkdtempSync(path.join(dataDir, "outside-"));
  fs.writeFileSync(path.join(outside, "c.cbz"), "");
  fs.mkdirSync(path.join(folders[MANGA], "Sample Series"), { recursive: true });
  fs.writeFileSync(path.join(folders[MANGA], "Sample Series", "d.cbz"), "");
  const link = path.join(outside, "link");
  try {
    fs.symlinkSync(target, link, "junction");
  } catch {
    t.skip("this machine cannot create directory links");
    return;
  }
  const { owningLibraryMatcher } =
    await import("../src/kavita/libraryPaths.js");
  const libraryOf = await owningLibraryMatcher([
    { id: DOUJINSHI, name: "Doujinshi", type: 0, paths: [folders[DOUJINSHI]] },
    { id: MANGA, name: "Manga", type: 0, paths: [folders[MANGA]] },
  ] as never);
  assert.equal((await libraryOf(path.join(link, "a.cbz")))?.id, DOUJINSHI);
  assert.equal(
    (await libraryOf(path.join(link, "deeper", "b.cbz")))?.id,
    DOUJINSHI
  );
  assert.equal(await libraryOf(path.join(outside, "c.cbz")), undefined);
  assert.equal(
    (await libraryOf(path.join(folders[MANGA], "Sample Series", "d.cbz")))?.id,
    MANGA
  );
});
