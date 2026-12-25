import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { eq } from "drizzle-orm";
import type { DoujinSource } from "../src/contracts/doujin.js";
import type {
  DoujinGallery,
  DoujinSearchResult,
} from "../src/downloader/types.js";
import { scannedChapters } from "./helpers/kavita.js";
import { settledTask, until } from "./helpers/waiting.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-search-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const {
  dismissBetterEditionFinds,
  listBetterEditionFinds,
  restoreBetterEditionFinds,
  runBetterEditionSearch,
  seriesScope,
} = await import("../src/services/betterEditionSearch.js");
const {
  invalidateDuplicateLibrary,
  noteGalleryTagsRecorded,
  recordGalleryIdentity,
} = await import("../src/services/galleryDuplicates.js");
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
const { libraryMutations } = await import("../src/lib/mutations.js");
const { needsAttention } = await import("../src/contracts/jobAttention.js");
const { setNotificationSettings } = await import("../src/services/settings.js");
const { notifyInBackground } = await import("../src/notify/dispatcher.js");
initDb();
jobQueue.registerHandler(runJob);

const SERIES_ID = 42;
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
/** The Kavita library's folder, the searched series' folder and another series' folder. */
let libraryRoot = "";
let seriesDir = "";
let otherSeriesDir = "";
let kavitaFolders: string[];
let kavitaFolderPath: string;
/** Where this machine has the folder Kavita reports. */
let localFolder: string;
/** The queries each stand-in Doujin Provider received, in order. */
let received: Record<DoujinSource, string[]>;
/** What each stand-in answers a query with: its results, and the total when there are more. */
let answers: Partial<
  Record<
    DoujinSource,
    (
      query: string,
      signal?: AbortSignal
    ) =>
      | DoujinSearchResult[]
      | { items: DoujinSearchResult[]; total: number }
      | Promise<DoujinSearchResult[]>
  >
>;
let kavitaReachable = true;

interface ArchiveFields {
  title?: string;
  artist?: string;
  language?: string;
  tags?: string;
  pages?: number;
}

/** A real archive with ComicInfo metadata, in the searched series unless a folder is given. */
function archive(
  name: string,
  fields: ArchiveFields = {},
  dir = seriesDir
): string {
  const { title, artist, language = "en", tags, pages = 20 } = fields;
  const file = path.join(dir, name);
  const xml = [
    title ? `<Title>${title}</Title>` : "",
    artist ? `<Artist>${artist}</Artist>` : "",
    language ? `<LanguageISO>${language}</LanguageISO>` : "",
    tags ? `<Tags>${tags}</Tags>` : "",
  ].join("");
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(`<ComicInfo>${xml}</ComicInfo>`),
      },
      ...Array.from({ length: pages }, (_, index) => ({
        name: `${String(index + 1).padStart(3, "0")}.jpg`,
        data: Buffer.from("image"),
      })),
    ])
  );
  return file;
}

/** A search result as a Doujin Provider's paged search returns it. */
function gallery(
  source: DoujinSource,
  galleryId: string,
  title: string,
  patch: Partial<DoujinSearchResult> = {}
): DoujinSearchResult {
  return {
    source,
    galleryId,
    title,
    artists: ["Sample Artist"],
    language: "english",
    pageCount: 20,
    tags: [],
    url: `https://${source}.example/g/${galleryId}`,
    ...patch,
  };
}

const run = () =>
  runBetterEditionSearch({ scope: seriesScope(SERIES_ID), log: () => {} });

/** Start the Task the way the web does, through the Task route. */
const startTask = (
  command: Record<string, unknown> = { seriesId: SERIES_ID }
) =>
  api.request("/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "find-better-editions", ...command }),
  });

async function startedTaskId(): Promise<number> {
  const response = await startTask();
  assert.equal(response.status, 202, await response.clone().text());
  const body: unknown = await response.json();
  assert.ok(body && typeof body === "object" && "id" in body);
  assert.equal(typeof body.id, "number");
  return body.id as number;
}

const settled = (id: number) =>
  settledTask(() => jobQueue.get(id), `Task ${id}`);

beforeEach(() => {
  for (const table of [
    schema.downloadQueue,
    schema.ownedGalleries,
    schema.galleryTags,
    schema.keyValueStore,
    schema.betterEditionFinds,
    schema.jobs,
    schema.jobLogs,
  ])
    getDb().delete(table).run();
  // Reopening drops in-memory duplicate state, as a restart would.
  closeDb();
  setDoujinFeatures(true);
  libraryRoot = fs.mkdtempSync(path.join(dataDir, "library-"));
  seriesDir = path.join(libraryRoot, "Sample Series");
  otherSeriesDir = path.join(libraryRoot, "Other Series");
  kavitaFolders = [libraryRoot];
  kavitaFolderPath = localFolder = seriesDir;
  fs.mkdirSync(seriesDir);
  fs.mkdirSync(otherSeriesDir);
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: fs.mkdtempSync(path.join(dataDir, "downloads-")),
  });
  kavitaReachable = true;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (!kavitaReachable) return new Response("down", { status: 500 });
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        { id: 1, name: "Doujinshi", type: 0, folders: kavitaFolders },
      ]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json(scannedChapters(localFolder, kavitaFolderPath));
    if (url.endsWith(`/api/Series/${SERIES_ID}`))
      return Response.json({
        id: SERIES_ID,
        libraryId: 1,
        name: "Sample Series",
        folderPath: kavitaFolderPath,
      });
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
      async searchPage(query, offset, limit, _sort, opts) {
        received[source].push(query);
        const answer = (await answers[source]?.(query, opts?.signal)) ?? [];
        const all = Array.isArray(answer) ? answer : answer.items;
        return {
          items: all.slice(offset, offset + limit),
          total: Array.isArray(answer) ? all.length : answer.total,
        };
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

test("a Better Edition of a copy in the series is stored with that copy", async () => {
  const copy = archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]", {
      coverUrl: "https://covers.example/hitomi/501.jpg",
    }),
    gallery("hitomi", "502", "A Different Work [Uncensored]"),
  ];

  const summary = await run();

  const finds = await listBetterEditionFinds();
  assert.deepEqual(
    finds.map(({ foundAt: _foundAt, ...find }) => find),
    [
      {
        source: "hitomi",
        galleryId: "501",
        title: "The Lantern Keeper [Decensored]",
        artists: ["Sample Artist"],
        language: "english",
        pageCount: 20,
        coverUrl: "https://covers.example/hitomi/501.jpg",
        url: "https://hitomi.example/g/501",
        ownedCopies: [
          {
            title: "The Lantern Keeper",
            source: "library",
            galleryId: copy,
            path: copy,
            match: "title",
            pageCount: 20,
          },
        ],
      },
    ]
  );
  assert.ok(!Number.isNaN(Date.parse(finds[0].foundAt)));
  assert.equal(summary.newFinds, 1);
});

test("only censored and unmarked copies with title and artist are searched for, and the rest are counted", async () => {
  archive("unmarked.cbz", { title: "Work One", artist: "Unmarked Artist" });
  archive("censored.cbz", {
    title: "Work Two",
    artist: "Censored Artist",
    tags: "mosaic censorship",
  });
  archive("uncensored.cbz", {
    title: "Work Three [Uncensored]",
    artist: "Uncensored Artist",
  });
  archive("contradictory.cbz", {
    title: "Work Four [Censored]",
    artist: "Contradictory Artist",
    tags: "uncensored",
  });
  archive("no-artist.cbz", { title: "Work Five" });
  archive("no-title.cbz", { artist: "Untitled Artist" });
  // Named by H-Tosho, so the scan keeps it for its gallery ID, without an artist.
  archive("Work Six [hitomi-600].cbz", { title: "Work Six" });
  archive(
    "elsewhere.cbz",
    { title: "Work Seven", artist: "Other Series Artist" },
    otherSeriesDir
  );

  const summary = await run();

  assert.deepEqual(received.nhentai, [
    'artist:"Censored Artist" uncensored language:"english"',
    'artist:"Unmarked Artist" uncensored language:"english"',
  ]);
  assert.equal(received.hitomi.length, 2);
  assert.equal(summary.missingMetadata, 3);
  assert.deepEqual(summary.providers, [
    { source: "hitomi", artistsSearched: 2, limitReached: [] },
    { source: "nhentai", artistsSearched: 2, limitReached: [] },
  ]);
});

test("an artist with several copies gets one query per language on each Doujin Provider, worded as that provider offers", async () => {
  archive("one.cbz", { title: "Work One", artist: "Sample Artist" });
  archive("two.cbz", { title: "Work Two", artist: "Sample Artist" });
  archive("three.cbz", {
    title: "Work Three",
    artist: "Sample Artist",
    language: "ja",
  });
  // No known language: searched in the Doujin Provider's default language.
  archive("four.cbz", {
    title: "Work Four",
    artist: "Sample Artist",
    language: "",
  });
  // The same artist spelled differently gets no query of its own.
  archive("zeta.cbz", { title: "Work Five", artist: "sample-artist" });

  const summary = await run();

  assert.deepEqual(received.hitomi, [
    "artist:sample_artist uncensored or decensored language:english",
    "artist:sample_artist uncensored or decensored language:japanese",
  ]);
  assert.deepEqual(received.nhentai, [
    'artist:"Sample Artist" uncensored language:"english"',
    'artist:"Sample Artist" uncensored language:"japanese"',
  ]);
  assert.deepEqual(received.ehentai, []);
  assert.deepEqual(summary.providers, [
    { source: "hitomi", artistsSearched: 1, limitReached: [] },
    { source: "nhentai", artistsSearched: 1, limitReached: [] },
  ]);
});

test("a work already owned uncensored produces no find", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive(
    "lantern-decensored.cbz",
    { title: "The Lantern Keeper [Decensored]", artist: "Sample Artist" },
    otherSeriesDir
  );
  answers.nhentai = () => [
    gallery("nhentai", "701", "The Lantern Keeper [Uncensored]"),
  ];

  const summary = await run();

  assert.equal(received.nhentai.length, 1);
  assert.deepEqual(await listBetterEditionFinds(), []);
  assert.equal(summary.newFinds, 0);
});

test("a copy is found by a title with its Edition Label behind a dash, and by a result's alternate title", async () => {
  const lantern = archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  const harbour = archive("harbour.cbz", {
    title: "Minato no Akari",
    artist: "Sample Artist",
  });
  answers.nhentai = () => [
    gallery("nhentai", "701", "The Lantern Keeper - Decensored Version"),
    gallery("nhentai", "702", "The Harbour Light [Uncensored]", {
      titleAlt: "[Sample Artist] Minato no Akari [English] [Uncensored]",
    }),
    gallery("nhentai", "703", "The Silent Orchard [Uncensored]", {
      titleAlt: "Shizuka na Kajuen",
    }),
  ];

  const summary = await run();

  assert.equal(summary.newFinds, 2);
  const finds = await listBetterEditionFinds();
  assert.deepEqual(
    finds
      .toSorted((a, b) => a.galleryId.localeCompare(b.galleryId))
      .map(({ galleryId, ownedCopies }) => [
        galleryId,
        ownedCopies.map((copy) => copy.path),
      ]),
    [
      ["701", [lantern]],
      ["702", [harbour]],
    ]
  );
});

test("a work already owned uncensored under a suffix label, or credited to its circle, produces no find", async () => {
  for (const [name, title] of [
    ["lantern", "The Lantern Keeper"],
    ["harbour", "The Harbour Light"],
  ])
    archive(`${name}.cbz`, { title, artist: "Sample Artist" });
  archive(
    "lantern-uncensored.cbz",
    { title: "The Lantern Keeper - Uncensored", artist: "Sample Artist" },
    otherSeriesDir
  );
  archive(
    "harbour-uncensored.cbz",
    { title: "The Harbour Light [Uncensored]", artist: "Sample Circle" },
    otherSeriesDir
  );
  answers.nhentai = () => [
    gallery("nhentai", "701", "The Lantern Keeper (Decensored)"),
    gallery("nhentai", "702", "The Harbour Light [Uncensored]", {
      groups: ["Sample Circle"],
    }),
  ];

  const summary = await run();

  assert.deepEqual(await listBetterEditionFinds(), []);
  assert.equal(summary.newFinds, 0);
});

test("a two-part title finds a copy named after either part, and a sequel or another part does not", async () => {
  const harbour = archive("harbour.cbz", {
    title: "The Harbour Light",
    artist: "Sample Artist",
    pages: 21,
  });
  const moth = archive("moth.cbz", {
    title: "Ga to Honoo | Moth and Flame",
    artist: "Sample Artist",
    pages: 21,
  });
  answers.nhentai = () => [
    gallery(
      "nhentai",
      "701",
      "Minato no Akari | The Harbour Light (Uncensored)"
    ),
    gallery(
      "nhentai",
      "702",
      "The Harbour Light - Minato no Akari (Uncensored)"
    ),
    gallery("nhentai", "703", "Moth and Flame [Uncensored]"),
    gallery(
      "nhentai",
      "704",
      "Minato no Akari 2 | The Harbour Light [Uncensored]"
    ),
    gallery("nhentai", "705", "The Harbour Light - Extra [Uncensored]"),
    gallery("nhentai", "706", "Moth and Flame ~ Sequel [Uncensored]"),
  ];

  const summary = await run();

  assert.equal(summary.newFinds, 3);
  const finds = await listBetterEditionFinds();
  assert.deepEqual(
    finds
      .toSorted((a, b) => a.galleryId.localeCompare(b.galleryId))
      .map(({ galleryId, ownedCopies }) => [
        galleryId,
        ownedCopies.map((copy) => copy.path),
      ]),
    [
      ["701", [harbour]],
      ["702", [harbour]],
      ["703", [moth]],
    ]
  );
});

test("a work already owned uncensored under one part of its title produces no find", async () => {
  archive("harbour.cbz", {
    title: "The Harbour Light",
    artist: "Sample Artist",
  });
  archive(
    "minato.cbz",
    {
      title: "Minato no Akari | The Harbour Light [Uncensored]",
      artist: "Sample Artist",
      pages: 21,
    },
    otherSeriesDir
  );
  answers.nhentai = () => [
    gallery("nhentai", "701", "The Harbour Light [Uncensored]"),
  ];

  const summary = await run();

  assert.deepEqual(await listBetterEditionFinds(), []);
  assert.equal(summary.newFinds, 0);
});

test("a Better Edition of a copy outside the series is not a find", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive(
    "harbour.cbz",
    { title: "The Harbour Light", artist: "Sample Artist" },
    otherSeriesDir
  );
  answers.hitomi = () => [
    gallery("hitomi", "801", "The Harbour Light [Uncensored]"),
  ];

  await run();

  assert.deepEqual(await listBetterEditionFinds(), []);
});

test("an artist with more than 100 results is read up to 100 and named in the summary", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Prolific Artist",
  });
  archive("harbour.cbz", {
    title: "The Harbour Light",
    artist: "Prolific Artist",
  });
  archive("quiet.cbz", { title: "A Quiet Work", artist: "Quiet Artist" });
  const prolific = Array.from({ length: 150 }, (_, index) =>
    gallery("nhentai", String(1000 + index), `Unrelated Work ${index}`, {
      artists: ["Prolific Artist"],
    })
  );
  prolific[99] = gallery("nhentai", "1099", "The Lantern Keeper [Uncensored]", {
    artists: ["Prolific Artist"],
  });
  prolific[100] = gallery("nhentai", "1100", "The Harbour Light [Uncensored]", {
    artists: ["Prolific Artist"],
  });
  answers.nhentai = (query) => (query.includes("Prolific") ? prolific : []);
  // Exactly at the limit is not cut short.
  answers.hitomi = (query) =>
    query.includes("prolific") ? prolific.slice(0, 100) : [];

  const summary = await run();

  assert.deepEqual(
    (await listBetterEditionFinds()).map((find) => find.galleryId),
    ["1099"]
  );
  assert.deepEqual(summary.providers, [
    { source: "hitomi", artistsSearched: 2, limitReached: [] },
    {
      source: "nhentai",
      artistsSearched: 2,
      limitReached: ["Prolific Artist"],
    },
  ]);
});

/** Run the search and keep the warnings it logged. */
async function runKeepingWarnings() {
  const warnings: string[] = [];
  const summary = await runBetterEditionSearch({
    scope: seriesScope(SERIES_ID),
    log: (level, message) => {
      if (level === "warn") warnings.push(message);
    },
  });
  return { summary, warnings };
}

/** One Owned Copy per artist, each with a Better Edition on nHentai: `Artist A`, `Artist B`, … */
function copiesByArtists(count: number): string[] {
  const artists = Array.from(
    { length: count },
    (_, index) => `Artist ${String.fromCodePoint(65 + index)}`
  );
  for (const artist of artists)
    archive(`${artist}.cbz`, { title: `Work by ${artist}`, artist });
  return artists;
}

/** A stand-in that fails for the named artists and has a Better Edition for every other. */
function failingFor(source: DoujinSource, failing: readonly string[] = []) {
  return (query: string) => {
    // Hitomi writes the artist as `artist_a`, nHentai as "Artist A".
    const letter = /artist:"?artist[ _](\w)/i.exec(query)?.[1].toUpperCase();
    const artist = `Artist ${letter}`;
    if (failing.includes(artist))
      throw new Error("The search host did not answer");
    return [
      gallery(source, `${letter}`, `Work by ${artist} [Uncensored]`, {
        artists: [artist],
      }),
    ];
  };
}

/** The stored finds, as `provider:artist letter`. */
const found = async () =>
  (await listBetterEditionFinds())
    .map((find) => `${find.source}:${find.galleryId}`)
    .toSorted();

test("one failed query is a warning, and that Doujin Provider goes on to its next artists", async () => {
  copiesByArtists(3);
  answers.nhentai = failingFor("nhentai", ["Artist A"]);

  const { summary, warnings } = await runKeepingWarnings();

  assert.deepEqual(received.nhentai, [
    'artist:"Artist A" uncensored language:"english"',
    'artist:"Artist B" uncensored language:"english"',
    'artist:"Artist C" uncensored language:"english"',
  ]);
  assert.deepEqual(await found(), ["nhentai:B", "nhentai:C"]);
  assert.deepEqual(warnings, [
    "nHentai: the search for Artist A (english) failed: The search host did not answer",
  ]);
  assert.deepEqual(summary.providers, [
    { source: "hitomi", artistsSearched: 3, limitReached: [] },
    { source: "nhentai", artistsSearched: 2, limitReached: [], failed: 1 },
  ]);
  assert.equal(summary.newFinds, 2);
});

test("three failed queries in a row stop that Doujin Provider, and the other one searches every artist", async () => {
  copiesByArtists(6);
  answers.hitomi = failingFor("hitomi");
  answers.nhentai = failingFor("nhentai", ["Artist B", "Artist C", "Artist D"]);

  const { summary, warnings } = await runKeepingWarnings();

  // Queries past Artist D may be out already, but their finds don't count.
  assert.deepEqual(received.nhentai.slice(0, 4), [
    'artist:"Artist A" uncensored language:"english"',
    'artist:"Artist B" uncensored language:"english"',
    'artist:"Artist C" uncensored language:"english"',
    'artist:"Artist D" uncensored language:"english"',
  ]);
  assert.equal(received.hitomi.length, 6);
  assert.deepEqual(await found(), [
    "hitomi:A",
    "hitomi:B",
    "hitomi:C",
    "hitomi:D",
    "hitomi:E",
    "hitomi:F",
    "nhentai:A",
  ]);
  assert.deepEqual(summary.providers, [
    { source: "hitomi", artistsSearched: 6, limitReached: [] },
    {
      source: "nhentai",
      artistsSearched: 1,
      limitReached: [],
      failed: 3,
      stopped: { reason: "3 queries in a row failed", artistsLeft: 5 },
    },
  ]);
  assert.equal(
    warnings.at(-1),
    "nHentai stopped: 3 queries in a row failed; 5 artists left for the next search"
  );
});

test("a query that succeeds after failures starts the count of failures in a row again", async () => {
  copiesByArtists(6);
  answers.nhentai = failingFor("nhentai", [
    "Artist A",
    "Artist B",
    "Artist D",
    "Artist E",
  ]);

  const { summary } = await runKeepingWarnings();

  assert.equal(received.nhentai.length, 6, "every artist was searched");
  assert.deepEqual(await found(), ["nhentai:C", "nhentai:F"]);
  assert.deepEqual(summary.providers[1], {
    source: "nhentai",
    artistsSearched: 2,
    limitReached: [],
    failed: 4,
  });
});

test("the search after a Doujin Provider stopped searches the artists it left", async () => {
  copiesByArtists(5);
  answers.nhentai = failingFor("nhentai", ["Artist A", "Artist B", "Artist C"]);
  const first = await run();
  assert.deepEqual(first.providers[1].stopped, {
    reason: "3 queries in a row failed",
    artistsLeft: 5,
  });
  assert.deepEqual(await found(), []);
  received.nhentai = [];
  answers.nhentai = failingFor("nhentai");

  const second = await run();

  assert.deepEqual(received.nhentai, [
    'artist:"Artist A" uncensored language:"english"',
    'artist:"Artist B" uncensored language:"english"',
    'artist:"Artist C" uncensored language:"english"',
    'artist:"Artist D" uncensored language:"english"',
    'artist:"Artist E" uncensored language:"english"',
  ]);
  assert.deepEqual(await found(), [
    "nhentai:A",
    "nhentai:B",
    "nhentai:C",
    "nhentai:D",
    "nhentai:E",
  ]);
  assert.deepEqual(second.providers[1], {
    source: "nhentai",
    artistsSearched: 5,
    limitReached: [],
  });
});

const warningsOf = (taskId: number) =>
  jobQueue
    .logs(taskId)
    .filter((line) => line.level === "warn")
    .map((line) => line.message);

test("a Task whose search had a failed query completes with warnings, and one without does not", async () => {
  copiesByArtists(2);
  answers.nhentai = failingFor("nhentai", ["Artist A"]);

  const troubledId = await startedTaskId();
  const troubled = await settled(troubledId);

  assert.equal(troubled.status, "completed", troubled.errorMessage ?? "");
  assert.deepEqual(troubled.result, {
    providers: [
      { source: "hitomi", artistsSearched: 2, limitReached: [] },
      { source: "nhentai", artistsSearched: 1, limitReached: [], failed: 1 },
    ],
    skipped: [{ source: "ehentai", reason: "no E-Hentai account is saved" }],
    newFinds: 1,
    missingMetadata: 0,
  });
  assert.equal(needsAttention(troubled), true);
  assert.deepEqual(warningsOf(troubledId), [
    "nHentai: the search for Artist A (english) failed: The search host did not answer",
  ]);

  answers.nhentai = failingFor("nhentai");
  const cleanId = await startedTaskId();
  const clean = await settled(cleanId);

  assert.equal(clean.status, "completed", clean.errorMessage ?? "");
  assert.equal(needsAttention(clean), false);
  assert.deepEqual(warningsOf(cleanId), []);
  assert.deepEqual(await found(), ["nhentai:A", "nhentai:B"]);
});

test("a Task whose search had a Doujin Provider stop completes with warnings and says what was left", async () => {
  copiesByArtists(4);
  answers.nhentai = failingFor("nhentai", ["Artist B", "Artist C", "Artist D"]);

  const taskId = await startedTaskId();
  const task = await settled(taskId);

  assert.equal(task.status, "completed", task.errorMessage ?? "");
  assert.equal(needsAttention(task), true);
  assert.deepEqual(task.result, {
    providers: [
      { source: "hitomi", artistsSearched: 4, limitReached: [] },
      {
        source: "nhentai",
        artistsSearched: 1,
        limitReached: [],
        failed: 3,
        stopped: { reason: "3 queries in a row failed", artistsLeft: 3 },
      },
    ],
    skipped: [{ source: "ehentai", reason: "no E-Hentai account is saved" }],
    newFinds: 1,
    missingMetadata: 0,
  });
  assert.equal(
    warningsOf(taskId).at(-1),
    "nHentai stopped: 3 queries in a row failed; 3 artists left for the next search"
  );
});

test("no outcome of the Task sends a Discord message", async () => {
  const webhookUrl = "https://discord.test/webhook/fixture";
  setNotificationSettings({ discord: { enabled: true, webhookUrl } });
  const kavita = globalThis.fetch;
  /** The title of each message the webhook received, in order. */
  const messages: unknown[] = [];
  globalThis.fetch = async (input, init) => {
    if (String(input) !== webhookUrl) return kavita(input, init);
    messages.push(JSON.parse(String(init?.body)).embeds[0].title);
    return new Response(null, { status: 204 });
  };
  try {
    copiesByArtists(4);
    answers.hitomi = failingFor("hitomi");
    answers.nhentai = failingFor("nhentai", [
      "Artist B",
      "Artist C",
      "Artist D",
    ]);
    const withFindsAndWarnings = await settled(await startedTaskId());
    assert.equal(withFindsAndWarnings.status, "completed");
    assert.equal((await found()).length, 5);

    const release = Promise.withResolvers<DoujinSearchResult[]>();
    answers.hitomi = () => release.promise;
    const cancelledId = await startedTaskId();
    await until(() => received.hitomi.length > 4, "the second search");
    await api.request(`/jobs/${cancelledId}/cancel`, { method: "POST" });
    release.resolve([]);
    assert.equal((await settled(cancelledId)).status, "cancelled");

    kavitaReachable = false;
    assert.equal((await settled(await startedTaskId())).status, "failed");

    // Background messages are sent one at a time, in order: when this one
    // arrives, any message a Task had sent would have arrived before it.
    notifyInBackground({ title: "After the Tasks", success: true }, (error) =>
      messages.push(error)
    );
    await until(() => messages.length > 0, "the message sent after the Tasks");
    assert.deepEqual(messages, ["After the Tasks"]);
  } finally {
    setNotificationSettings({ discord: { enabled: false, webhookUrl: "" } });
  }
});

test("seeing a stored find again updates it and does not count it as new", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];
  assert.equal((await run()).newFinds, 1);
  const [first] = await listBetterEditionFinds();
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored] [Digital]", {
      pageCount: 21,
    }),
  ];

  const summary = await run();

  const finds = await listBetterEditionFinds();
  assert.equal(summary.newFinds, 0);
  assert.equal(finds.length, 1);
  assert.equal(finds[0].title, "The Lantern Keeper [Decensored] [Digital]");
  assert.equal(finds[0].pageCount, 21);
  assert.equal(finds[0].foundAt, first.foundAt);
});

/** The gallery IDs listed in a view, in a fixed order. */
const idsIn = async (view?: "waiting" | "dismissed") =>
  (await listBetterEditionFinds(view)).map((find) => find.galleryId).toSorted();

/** Dismiss a Hitomi find at a time of its own: dismissals are told apart by their time. */
async function dismissLater(galleryId: string): Promise<void> {
  dismissBetterEditionFinds([{ source: "hitomi", galleryId }]);
  await new Promise((resolve) => setTimeout(resolve, 5));
}

test("a dismissed find leaves the waiting list and is listed as dismissed", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive("harbour.cbz", { title: "Harbour Lights", artist: "Sample Artist" });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
    gallery("hitomi", "502", "Harbour Lights [Uncensored]"),
  ];
  await run();
  assert.deepEqual(await idsIn("waiting"), ["501", "502"]);
  assert.deepEqual(await idsIn("dismissed"), []);

  const dismissed = dismissBetterEditionFinds([
    { source: "hitomi", galleryId: "501" },
  ]);

  assert.equal(dismissed, 1);
  assert.deepEqual(await idsIn("waiting"), ["502"]);
  assert.deepEqual(await idsIn("dismissed"), ["501"]);
  // The waiting list is what a caller gets when it names no view.
  assert.deepEqual(await idsIn(), ["502"]);
});

test("a dismissed find stays dismissed when a later search finds it again, and restoring it brings it back", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];
  await run();
  dismissBetterEditionFinds([{ source: "hitomi", galleryId: "501" }]);
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored] [Digital]"),
  ];

  const again = await run();

  assert.equal(again.newFinds, 0);
  assert.deepEqual(await idsIn("waiting"), []);
  // The search still updates what it stored for the dismissed find.
  assert.deepEqual(
    (await listBetterEditionFinds("dismissed")).map((find) => find.title),
    ["The Lantern Keeper [Decensored] [Digital]"]
  );

  const restored = restoreBetterEditionFinds([
    { source: "hitomi", galleryId: "501" },
  ]);

  assert.equal(restored, 1);
  assert.deepEqual(await idsIn("waiting"), ["501"]);
  assert.deepEqual(await idsIn("dismissed"), []);
  // A restored find is an ordinary waiting find again: a search leaves it there.
  await run();
  assert.deepEqual(await idsIn("waiting"), ["501"]);
});

test("the finds dismissed last are listed first, and dismissing one again does not move it", async () => {
  const titles = ["Work One", "Work Two", "Work Three"];
  titles.forEach((title, index) =>
    archive(`${index}.cbz`, { title, artist: "Sample Artist" })
  );
  answers.hitomi = () =>
    titles.map((title, index) =>
      gallery("hitomi", String(700 + index), `${title} [Uncensored]`)
    );
  await run();
  await dismissLater("701");
  await dismissLater("700");
  await dismissLater("702");

  await dismissLater("701");

  assert.deepEqual(
    (await listBetterEditionFinds("dismissed")).map((find) => find.galleryId),
    ["702", "700", "701"]
  );
});

test("dismissing or restoring a gallery that is not a stored find changes nothing", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];
  await run();

  // The same gallery ID on another Doujin Provider is another gallery.
  assert.equal(
    dismissBetterEditionFinds([
      { source: "nhentai", galleryId: "501" },
      { source: "hitomi", galleryId: "999" },
    ]),
    0
  );
  assert.equal(
    restoreBetterEditionFinds([{ source: "hitomi", galleryId: "999" }]),
    0
  );
  assert.deepEqual(await idsIn("waiting"), ["501"]);
  assert.deepEqual(await idsIn("dismissed"), []);

  // A dismissal belongs to the Kavita server the find was found on.
  setKavitaConnection({ baseUrl: "https://other.example", apiKey: "secret" });
  assert.equal(
    dismissBetterEditionFinds([{ source: "hitomi", galleryId: "501" }]),
    0
  );
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  assert.deepEqual(await idsIn("waiting"), ["501"]);
});

test("a dismissed find is not listed once its gallery is downloaded or its Owned Copy is gone", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  const harbour = archive("harbour.cbz", {
    title: "Harbour Lights",
    artist: "Sample Artist",
  });
  archive("meadow.cbz", { title: "Quiet Meadow", artist: "Sample Artist" });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
    gallery("hitomi", "502", "Harbour Lights [Uncensored]"),
    gallery("hitomi", "503", "Quiet Meadow [Uncensored]"),
  ];
  await run();
  dismissBetterEditionFinds(
    ["501", "502", "503"].map((galleryId) => ({
      source: "hitomi" as const,
      galleryId,
    }))
  );
  assert.deepEqual(await idsIn("dismissed"), ["501", "502", "503"]);

  // 501 was downloaded after all, and the copy 502 improves on was deleted.
  getDb()
    .insert(schema.downloadQueue)
    .values({ source: "hitomi", galleryId: "501", status: "completed" })
    .run();
  fs.rmSync(harbour);

  assert.deepEqual(await idsIn("dismissed"), ["503"]);
  assert.deepEqual(await idsIn("waiting"), []);
});

test("finds belong to the Kavita server they were found on", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];
  await run();
  assert.equal((await listBetterEditionFinds()).length, 1);

  setKavitaConnection({ baseUrl: "https://other.example", apiKey: "secret" });

  assert.deepEqual(await listBetterEditionFinds(), []);
});

test("the search fails with a plain reason when Kavita is unreachable", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  kavitaReachable = false;

  await assert.rejects(
    run(),
    /^Error: Kavita did not answer, so this series' archives could not be found\./
  );
  assert.deepEqual(received, { hitomi: [], nhentai: [], ehentai: [] });
});

test("a series search discovers Owned Copies for a secondary root in the shared download directory", async () => {
  const primary = path.join(dataDir, "kavita", "Primary");
  const secondary = path.join(dataDir, "kavita", "Secondary");
  const relative = path.join("Author", "Sample Series");
  const target = path.join(libraryRoot, relative);
  const namesake = path.join(libraryRoot, "Secondary", relative);
  for (const dir of [target, namesake]) fs.mkdirSync(dir, { recursive: true });
  kavitaFolders = [primary, secondary];
  kavitaFolderPath = path.join(secondary, relative);
  localFolder = target;
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: libraryRoot,
  });
  const lantern = archive(
    "lantern.cbz",
    { title: "The Lantern Keeper", artist: "Sample Artist" },
    target
  );
  const harbour = archive(
    "harbour.cbz",
    { title: "Harbour Lights", artist: "Sample Artist" },
    target
  );
  archive(
    "namesake.cbz",
    { title: "A Different Work", artist: "Other Artist" },
    namesake
  );
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
    gallery("hitomi", "502", "Harbour Lights [Uncensored]"),
    gallery("hitomi", "503", "A Different Work [Uncensored]", {
      artists: ["Other Artist"],
    }),
  ];

  await run();

  const hitomiQuery =
    "artist:sample_artist uncensored or decensored language:english";
  const nhentaiQuery = 'artist:"Sample Artist" uncensored language:"english"';
  assert.deepEqual(received, {
    hitomi: [hitomiQuery],
    nhentai: [nhentaiQuery],
    ehentai: [],
  });
  assert.deepEqual(
    Object.fromEntries(
      (await listBetterEditionFinds()).map((find) => [
        find.galleryId,
        find.ownedCopies.map((copy) => copy.path),
      ])
    ),
    { "501": [lantern], "502": [harbour] }
  );

  await run();
  assert.deepEqual(received, {
    hitomi: [hitomiQuery, hitomiQuery],
    nhentai: [nhentaiQuery, nhentaiQuery],
    ehentai: [],
  });
});

test("a series search uses the Owned Copy at the mapped location", async () => {
  const remoteRoot = path.join(dataDir, "kavita-library");
  const mappedRoot = fs.mkdtempSync(path.join(dataDir, "mapped-"));
  const mappedSeries = path.join(mappedRoot, "Sample Series");
  fs.mkdirSync(mappedSeries);
  kavitaFolders = [remoteRoot];
  kavitaFolderPath = path.join(remoteRoot, "Sample Series");
  localFolder = mappedSeries;
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: libraryRoot,
    libraryPathMappings: [{ kavitaPath: remoteRoot, localPath: mappedRoot }],
  });
  const copy = archive(
    "lantern.cbz",
    { title: "The Lantern Keeper", artist: "Sample Artist" },
    mappedSeries
  );
  archive("namesake.cbz", {
    title: "A Different Work",
    artist: "Other Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];

  await run();

  assert.deepEqual(received.hitomi, [
    "artist:sample_artist uncensored or decensored language:english",
  ]);
  assert.deepEqual(
    (await listBetterEditionFinds()).map((find) =>
      find.ownedCopies.map((owned) => owned.path)
    ),
    [[copy]]
  );
});

test("a series search leaves out the archives of other series in a shared folder", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive(
    "harbour.cbz",
    { title: "Harbour Lights", artist: "Other Artist" },
    otherSeriesDir
  );
  // Kavita reports the folder above both for each of them.
  kavitaFolders = [path.dirname(libraryRoot)];
  kavitaFolderPath = libraryRoot;
  const kavitaFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) =>
    String(input).includes("/api/Search/chapters-by-series")
      ? Response.json(scannedChapters(seriesDir))
      : kavitaFetch(input, init);

  await run();

  assert.deepEqual(received.hitomi, [
    "artist:sample_artist uncensored or decensored language:english",
  ]);
});

for (const state of ["missing", "unreadable"]) {
  test(
    "a series search reports a mapped folder that is " +
      state +
      " even with a shared-directory namesake",
    async (t) => {
      const remoteRoot = path.join(dataDir, "kavita-library");
      const mappedRoot = path.join(libraryRoot, "mapped-library");
      const mappedFolder = path.join(mappedRoot, "Sample Series");
      kavitaFolders = [remoteRoot];
      kavitaFolderPath = path.join(remoteRoot, "Sample Series");
      archive("namesake.cbz", {
        title: "A Different Work",
        artist: "Other Artist",
      });
      setDownloaderSettings({
        ...DEFAULT_DOWNLOADER,
        downloadDirectory: libraryRoot,
        libraryPathMappings: [
          { kavitaPath: remoteRoot, localPath: mappedRoot },
        ],
      });

      if (state === "unreadable") {
        fs.mkdirSync(mappedFolder, { recursive: true });
        const readdir = fs.promises.readdir;
        t.mock.method(
          fs.promises,
          "readdir",
          async (...args: Parameters<typeof readdir>) => {
            const [dir] = args;
            if (dir === mappedFolder)
              throw Object.assign(new Error("Permission denied"), {
                code: "EACCES",
                syscall: "scandir",
                path: dir,
              });
            return readdir(...args);
          }
        );
      }
      await assert.rejects(run(), (error: Error) => {
        assert.match(error.message, /mapped folder .* is unavailable/i);
        assert.ok(error.message.includes(mappedFolder));
        assert.match(error.message, /mounted and accessible/i);
        return true;
      });
      assert.deepEqual(received, { hitomi: [], nhentai: [], ehentai: [] });
    }
  );
}

test("started through the Task route, the search settles as completed with its summary", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive("no-artist.cbz", { title: "Work Five" });
  answers.nhentai = () => [
    gallery("nhentai", "701", "The Lantern Keeper [Uncensored]"),
  ];

  const task = await settled(await startedTaskId());

  assert.equal(task.status, "completed", task.errorMessage ?? "");
  assert.deepEqual(task.result, {
    providers: [
      { source: "hitomi", artistsSearched: 1, limitReached: [] },
      { source: "nhentai", artistsSearched: 1, limitReached: [] },
    ],
    skipped: [{ source: "ehentai", reason: "no E-Hentai account is saved" }],
    newFinds: 1,
    missingMetadata: 1,
  });
  assert.deepEqual(task.context?.series, [
    { id: SERIES_ID, name: "Sample Series" },
  ]);
  assert.deepEqual(
    (await listBetterEditionFinds()).map((find) => find.galleryId),
    ["701"]
  );
});

test("a second search is refused with a plain reason while one is queued or running", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  const provider = Promise.withResolvers<DoujinSearchResult[]>();
  answers.nhentai = () => provider.promise;
  const first = await startedTaskId();
  await until(() => received.nhentai.length === 1, "the first search to run");

  const refused = await startTask();

  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), {
    error:
      "A Better Edition Search is already queued or running. Start another once it has settled, or cancel it first.",
  });
  provider.resolve([]);
  assert.equal((await settled(first)).status, "completed");

  // Once it has settled another may start; while that one is still queued, a third is refused.
  const second = jobQueue.enqueue("find-better-editions", {
    seriesId: SERIES_ID,
  });
  assert.equal(jobQueue.get(second)!.status, "queued");
  assert.throws(
    () => jobQueue.enqueue("find-better-editions", { seriesId: SERIES_ID }),
    /already queued or running/
  );
  assert.equal((await settled(second)).status, "completed");
});

test("cancelling stops the Task and keeps what it has found", async () => {
  archive("one.cbz", { title: "The Lantern Keeper", artist: "Artist One" });
  archive("two.cbz", { title: "The Harbour Light", artist: "Artist Two" });
  let taskId = 0;
  answers.nhentai = async () => {
    await until(() => taskId !== 0, "the Task reference");
    const cancelled = await api.request(`/jobs/${taskId}/cancel`, {
      method: "POST",
    });
    assert.equal(cancelled.status, 200);
    return [
      gallery("nhentai", "501", "The Lantern Keeper [Decensored]", {
        artists: ["Artist One"],
      }),
    ];
  };
  // A Doujin Provider that is waiting on the network when the Task is cancelled.
  answers.hitomi = (_query, signal) =>
    new Promise((_resolve, reject) => {
      const abort = () =>
        reject(new DOMException("This operation was aborted", "AbortError"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });

  taskId = await startedTaskId();
  const task = await settled(taskId);

  assert.equal(task.status, "cancelled", task.errorMessage ?? "");
  // Both are asked about both artists at once.
  assert.equal(received.nhentai.length, 2);
  assert.equal(received.hitomi.length, 2);
  assert.deepEqual(
    (await listBetterEditionFinds()).map((find) => find.galleryId),
    ["501"]
  );
});

/** A Doujin Provider that is waiting on the network until the Task is cancelled. */
const waiting = (_query: string, signal?: AbortSignal) =>
  new Promise<DoujinSearchResult[]>((_resolve, reject) => {
    signal?.addEventListener(
      "abort",
      () =>
        reject(new DOMException("This operation was aborted", "AbortError")),
      { once: true }
    );
  });

test("a query interrupted by cancelling is not a failed query", async () => {
  archive("one.cbz", { title: "The Lantern Keeper", artist: "Artist One" });
  // Both Doujin Providers are on their last query.
  answers.hitomi = waiting;
  answers.nhentai = waiting;

  const taskId = await startedTaskId();
  await until(
    () => received.hitomi.length === 1 && received.nhentai.length === 1,
    "both queries to be sent"
  );
  await api.request(`/jobs/${taskId}/cancel`, { method: "POST" });
  const task = await settled(taskId);

  assert.equal(task.status, "cancelled", task.errorMessage ?? "");
  assert.deepEqual(
    jobQueue.logs(taskId).filter((line) => line.level === "warn"),
    []
  );
});

test("a search that fails keeps the finds it has stored", async () => {
  copiesByArtists(4);
  answers.nhentai = failingFor("nhentai");
  // Not a failed query: this stand-in cannot be searched at all.
  doujinProviders.hitomi = {
    ...doujinProviders.hitomi,
    get searchPage(): never {
      throw new Error("This stand-in is broken");
    },
  };

  await assert.rejects(run(), /^Error: This stand-in is broken$/);

  // The three queries that were out; the fourth was never sent.
  assert.equal(received.nhentai.length, 3);
  assert.deepEqual(await found(), ["nhentai:A", "nhentai:B", "nhentai:C"]);
});

test("the Task takes no library ownership", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  // A library-wide Task, such as a merge or a scan, holds every series.
  const release = Promise.withResolvers<void>();
  const owner = libraryMutations.run(["*"], () => release.promise);
  try {
    const task = await settled(await startedTaskId());

    assert.equal(task.status, "completed", task.errorMessage ?? "");
    assert.equal(received.hitomi.length, 1);
  } finally {
    release.resolve();
    await owner;
  }
});

test("a command that names no series and no libraries is refused before it becomes a Task", async () => {
  const response = await startTask({});

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "seriesId or libraryIds required",
  });
});

test("a copy whose language is a regional code, or a code beyond the common few, is searched in that language", async () => {
  archive("one.cbz", {
    title: "Work One",
    artist: "Artist A",
    language: "en-US",
  });
  archive("two.cbz", { title: "Work Two", artist: "Artist B", language: "ru" });
  archive("three.cbz", {
    title: "Work Three",
    artist: "Artist C",
    language: "zh_CN",
  });
  archive("four.cbz", {
    title: "Work Four",
    artist: "Artist D",
    language: "pt-BR",
  });
  answers.hitomi = (query) =>
    query.includes("artist_a")
      ? [
          gallery("hitomi", "511", "Work One [Decensored]", {
            artists: ["Artist A"],
          }),
        ]
      : [];

  await run();

  assert.deepEqual(received.nhentai, [
    'artist:"Artist A" uncensored language:"english"',
    'artist:"Artist B" uncensored language:"russian"',
    'artist:"Artist C" uncensored language:"chinese"',
    'artist:"Artist D" uncensored language:"portuguese"',
  ]);
  assert.deepEqual(received.hitomi, [
    "artist:artist_a uncensored or decensored language:english",
    "artist:artist_b uncensored or decensored language:russian",
    "artist:artist_c uncensored or decensored language:chinese",
    "artist:artist_d uncensored or decensored language:portuguese",
  ]);
  assert.deepEqual(
    (await listBetterEditionFinds()).map((find) => find.galleryId),
    ["511"],
    "the English result is the same language as the en-US copy"
  );
});

test("a work already owned uncensored produces no find when the uncensored editions differ by a page or two", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
    pages: 20,
  });
  archive(
    "lantern-decensored.cbz",
    {
      title: "The Lantern Keeper [Decensored]",
      artist: "Sample Artist",
      pages: 22,
    },
    otherSeriesDir
  );
  answers.nhentai = () => [
    gallery("nhentai", "701", "The Lantern Keeper [Uncensored]"),
    gallery("nhentai", "702", "The Lantern Keeper [Uncensored]", {
      pageCount: 21,
    }),
  ];

  const summary = await run();

  assert.deepEqual(await listBetterEditionFinds(), []);
  assert.equal(summary.newFinds, 0);
});

/** Both lists' gallery IDs. */
const listed = async () => ({
  waiting: await idsIn(),
  dismissed: await idsIn("dismissed"),
});

/** Record a gallery as downloaded through H-Tosho, the way a completed download leaves it. */
function downloaded(result: DoujinSearchResult): void {
  recordGalleryIdentity({
    ...result,
    tags: result.tags ?? [],
    pages: Array.from({ length: result.pageCount ?? 0 }, () => "page"),
    previewPages: [],
  } as unknown as DoujinGallery);
  getDb()
    .insert(schema.ownedGalleries)
    .values({ source: result.source, galleryId: result.galleryId })
    .run();
  noteGalleryTagsRecorded(result.source, result.galleryId, { owned: true });
}

test("once one uncensored edition of a work is downloaded, the finds for the same work on the other Doujin Providers leave both lists", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  archive("harbour.cbz", {
    title: "The Harbour Light",
    artist: "Sample Artist",
  });
  const onHitomi = gallery("hitomi", "501", "The Lantern Keeper [Decensored]");
  answers.hitomi = () => [onHitomi];
  answers.nhentai = () => [
    gallery("nhentai", "901", "The Lantern Keeper [Uncensored]"),
    // Another upload of the same edition, with a credits page.
    gallery("nhentai", "902", "The Lantern Keeper [Decensored]", {
      pageCount: 21,
    }),
    gallery("nhentai", "903", "The Harbour Light [Uncensored]"),
  ];
  await run();
  dismissBetterEditionFinds([{ source: "nhentai", galleryId: "902" }]);
  assert.deepEqual(await listed(), {
    waiting: ["501", "901", "903"],
    dismissed: ["902"],
  });

  downloaded(onHitomi);

  // The other work's find stays; the copy it improves on has no better edition yet.
  assert.deepEqual(await listed(), { waiting: ["903"], dismissed: [] });
  const count = await api.request("/doujin/better-editions/count");
  assert.deepEqual(await count.json(), { count: 1 });
});

test("a find comes back when the download that hid it is no longer owned", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  const onHitomi = gallery("hitomi", "501", "The Lantern Keeper [Decensored]");
  answers.hitomi = () => [onHitomi];
  answers.nhentai = () => [
    gallery("nhentai", "901", "The Lantern Keeper [Uncensored]"),
  ];
  await run();
  downloaded(onHitomi);
  assert.deepEqual(await listBetterEditionFinds(), []);

  getDb().delete(schema.ownedGalleries).run();
  // Reopening drops the ownership held in memory, as a restart would.
  closeDb();

  assert.deepEqual(
    (await listBetterEditionFinds()).map((find) => find.galleryId).toSorted(),
    ["501", "901"]
  );
});

test("listing looks for a copy on disk once, however many finds improve on it", async (t) => {
  const copy = archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
    gallery("hitomi", "502", "The Lantern Keeper [Uncensored]"),
  ];
  answers.nhentai = () => [
    gallery("nhentai", "901", "The Lantern Keeper [Uncensored]"),
    gallery("nhentai", "902", "The Lantern Keeper [Decensored]"),
  ];
  await run();
  const looked = t.mock.method(fs.promises, "access");

  assert.equal((await listBetterEditionFinds()).length, 4);

  assert.equal(
    looked.mock.calls.filter((call) => call.arguments[0] === copy).length,
    1
  );
});

test("a search looks for an Owned Copy on disk once, however many queries find a Better Edition of it", async (t) => {
  const copy = archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Artist One, Artist Two, Artist Three",
  });
  // Every artist's query, on both Doujin Providers, finds the same uncensored upload.
  const artists = ["Artist One", "Artist Two", "Artist Three"];
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]", { artists }),
  ];
  answers.nhentai = () => [
    gallery("nhentai", "901", "The Lantern Keeper [Uncensored]", { artists }),
  ];
  const looked = t.mock.method(fs.promises, "access");

  const summary = await run();

  assert.equal(received.hitomi.length + received.nhentai.length, 6);
  assert.equal(summary.newFinds, 2);
  assert.equal(
    looked.mock.calls.filter((call) => call.arguments[0] === copy).length,
    1
  );
});

test("a queued download of one edition hides the same work's other finds, and they come back when it fails", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  const onHitomi = gallery("hitomi", "501", "The Lantern Keeper [Decensored]");
  answers.hitomi = () => [onHitomi];
  answers.nhentai = () => [
    gallery("nhentai", "901", "The Lantern Keeper [Uncensored]"),
  ];
  await run();
  // The download review records the gallery, then the download is queued.
  recordGalleryIdentity({
    ...onHitomi,
    tags: [],
    pages: Array.from({ length: 20 }, () => "page"),
    previewPages: [],
  } as unknown as DoujinGallery);
  getDb()
    .insert(schema.downloadQueue)
    .values({ source: "hitomi", galleryId: "501", status: "queued" })
    .run();

  // The queued find itself stays until its download completes.
  assert.deepEqual(await idsIn(), ["501"]);

  getDb().update(schema.downloadQueue).set({ status: "failed" }).run();

  assert.deepEqual(await idsIn(), ["501", "901"]);
});

/** Put a gallery in the download queue. */
const queueDownload = (source: DoujinSource, galleryId: string) =>
  getDb()
    .insert(schema.downloadQueue)
    .values({ source, galleryId, status: "queued" })
    .run();

/** What a Better Edition route answers. */
async function read(query: string): Promise<Record<string, unknown>> {
  const response = await api.request(`/doujin/better-editions${query}`);
  return (await response.json()) as Record<string, unknown>;
}
const idsShown = async (view: "waiting" | "dismissed") =>
  ((await read(`?view=${view}`)).items as { galleryId: string }[])
    .map((find) => find.galleryId)
    .toSorted();
/** Both lists as the tab reads them, once Home's count agrees with the waiting one. */
async function shown() {
  const lists = {
    waiting: await idsShown("waiting"),
    dismissed: await idsShown("dismissed"),
  };
  assert.deepEqual(await read("/count"), { count: lists.waiting.length });
  return lists;
}

test("queueing one find hides the others for the same archive whatever their titles, until the download fails, is cancelled or is removed", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper | Glass Harbour",
    artist: "Sample Artist",
  });
  archive("meadow.cbz", { title: "Meadow Song", artist: "Sample Artist" });
  answers.hitomi = () => [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];
  answers.nhentai = () => [
    gallery("nhentai", "901", "Glass Harbour [Uncensored]"),
    gallery("nhentai", "902", "Glass Harbour [Decensored]"),
    gallery("nhentai", "903", "Meadow Song [Uncensored]"),
  ];
  await run();
  dismissBetterEditionFinds([{ source: "nhentai", galleryId: "902" }]);
  const all = { waiting: ["501", "901", "903"], dismissed: ["902"] };
  assert.deepEqual(await shown(), all);

  queueDownload("hitomi", "501");
  // The queued find itself stays until its download completes.
  const hidden = { waiting: ["501", "903"], dismissed: [] };
  assert.deepEqual(await shown(), hidden);
  for (const [change, expected] of [
    [{ status: "downloading" }, hidden],
    [{ status: "paused" }, hidden],
    [{ status: "failed" }, all],
    [{ status: "queued" }, hidden],
    [{ status: "failed", errorCode: "cancelled" }, all],
    [{ status: "queued", errorCode: null }, hidden],
    [{ status: "completed" }, { waiting: ["903"], dismissed: [] }],
  ] as const) {
    getDb().update(schema.downloadQueue).set(change).run();
    assert.deepEqual(await shown(), expected, JSON.stringify(change));
  }
  getDb().delete(schema.downloadQueue).run();
  assert.deepEqual(await shown(), all);

  // A dismissed find that is queued hides the waiting ones just the same.
  queueDownload("nhentai", "902");
  assert.deepEqual(await shown(), { waiting: ["903"], dismissed: ["902"] });
});

test("a find that improves on several archives stays listed until each of them has another find queued or downloaded", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper | Glass Harbour",
    artist: "Sample Artist",
  });
  const signals = archive("signals.cbz", {
    title: "Glass Harbour | Night Signals",
    artist: "Sample Artist",
  });
  answers.hitomi = () => [
    gallery("hitomi", "501", "Glass Harbour [Decensored]"),
  ];
  answers.nhentai = () => [
    gallery("nhentai", "901", "The Lantern Keeper [Uncensored]"),
    gallery("nhentai", "902", "Night Signals [Uncensored]"),
  ];
  await run();
  assert.deepEqual(await idsIn(), ["501", "901", "902"]);

  queueDownload("nhentai", "901");
  assert.deepEqual(await idsIn(), ["501", "901", "902"]);

  queueDownload("nhentai", "902");
  assert.deepEqual(await idsIn(), ["901", "902"]);

  getDb()
    .update(schema.downloadQueue)
    .set({ status: "failed" })
    .where(eq(schema.downloadQueue.galleryId, "902"))
    .run();
  assert.deepEqual(await idsIn(), ["501", "901", "902"]);

  // An archive that is gone needs no other find.
  fs.rmSync(signals);
  assert.deepEqual(await idsIn(), ["901"]);
});

test("a find matched by its alternate title leaves the list once another uncensored edition is downloaded, even one no search found", async () => {
  archive("lantern.cbz", {
    title: "The Lantern Keeper",
    artist: "Sample Artist",
  });
  answers.nhentai = () => [
    gallery("nhentai", "901", "Toudai Mori no Hito [Decensored]", {
      titleAlt: "The Lantern Keeper",
    }),
  ];
  await run();
  assert.deepEqual(await idsIn(), ["901"]);

  downloaded(gallery("hitomi", "501", "The Lantern Keeper [Uncensored]"));

  assert.deepEqual(await idsIn(), []);
});
