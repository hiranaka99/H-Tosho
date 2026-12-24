import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { sql } from "drizzle-orm";
import type { DoujinSource } from "../src/contracts/doujin.js";
import { parseJobCommand } from "../src/contracts/jobs.js";
import type { DoujinSearchResult } from "../src/downloader/types.js";
import type { BetterEditionSearchScope } from "../src/services/betterEditionSearch.js";
import { scannedChapters } from "./helpers/kavita.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-search-memory-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const {
  dismissBetterEditionFinds,
  listBetterEditionFinds,
  pruneBetterEditionSearch,
  runBetterEditionSearch,
  seriesScope,
} = await import("../src/services/betterEditionSearch.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const { setDownloaderSettings, setKavitaConnection, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();

const SERIES_ID = 42;
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
/** The Kavita library's folder and the searched series' folder inside it. */
let libraryRoot = "";
let seriesDir = "";
/** The queries each stand-in Doujin Provider received since the last `sent()`, in order. */
let received: Record<DoujinSource, string[]>;
/** What each stand-in answers a query with; a stand-in that throws fails the query. */
let answers: Partial<
  Record<DoujinSource, (query: string) => DoujinSearchResult[]>
>;
/**
 * The stand-ins whose metadata step is down, as a Doujin Provider's adapter
 * meets it: it has a result for every query but cannot read its artists.
 */
let metadataDown: Set<DoujinSource>;

interface ArchiveFields {
  title: string;
  artist: string;
  language?: string;
}

/** A real archive with ComicInfo metadata, in the searched series. */
function archive(name: string, fields: ArchiveFields): string {
  const { title, artist, language = "en" } = fields;
  const file = path.join(seriesDir, name);
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          `<ComicInfo><Title>${title}</Title><Artist>${artist}</Artist><LanguageISO>${language}</LanguageISO></ComicInfo>`
        ),
      },
      { name: "001.jpg", data: Buffer.from("image") },
    ])
  );
  // The library scan is cached; a changed archive is only seen by a fresh one.
  invalidateDuplicateLibrary();
  return file;
}

/**
 * The series' archives as a scope that honours the memory, the way a search
 * over libraries does. A search for one series never does.
 */
const remembering = (): BetterEditionSearchScope => ({
  ...seriesScope(SERIES_ID),
  honoursMemory: true,
});

const search = (
  options: Partial<Parameters<typeof runBetterEditionSearch>[0]> = {}
): ReturnType<typeof runBetterEditionSearch> =>
  runBetterEditionSearch({
    scope: remembering(),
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

/** A Better Edition of the copy with this title and artist: its uncensored upload. */
const betterEdition = (
  source: DoujinSource,
  galleryId: string,
  { title, artist }: ArchiveFields
): DoujinSearchResult => ({
  source,
  galleryId,
  title: `${title} [Uncensored]`,
  artists: [artist],
  language: "english",
  pageCount: 1,
  tags: [],
});

/** The stored finds, as `provider:gallery`. */
const found = async () =>
  (await listBetterEditionFinds())
    .map((find) => `${find.source}:${find.galleryId}`)
    .toSorted();

type WrittenTable = "better_edition_finds" | "better_edition_searched";

/**
 * Make the writes of new rows to a table fail, as a full disk would: every
 * one, or those whose row matches a condition on `NEW`.
 */
function failWrites(table: WrittenTable, when = "1") {
  getDb().run(
    sql.raw(
      `CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`
    )
  );
}

/**
 * Take the database back to before searches recorded the version of their
 * matching rule (schema version 45), then start H-Tosho on it again.
 */
function updateFromBeforeRuleVersions() {
  getDb().run(
    sql.raw("ALTER TABLE better_edition_searched DROP COLUMN rule_version")
  );
  getDb().run(sql.raw("DELETE FROM schema_migrations WHERE version >= 46"));
  closeDb();
  initDb();
}

/** Leave the memory as an update that raises the rule's version meets it: made with the version before. */
function raiseRuleVersion() {
  getDb().run(
    sql.raw(
      "UPDATE better_edition_searched SET rule_version = rule_version - 1"
    )
  );
}

/** Let writes succeed again. */
function allowWrites(table: WrittenTable) {
  getDb().run(sql.raw(`DROP TRIGGER IF EXISTS fail_${table}`));
}

beforeEach(() => {
  for (const table of [schema.keyValueStore, schema.betterEditionFinds])
    getDb().delete(table).run();
  allowWrites("better_edition_finds");
  allowWrites("better_edition_searched");
  // Reopening drops in-memory duplicate state, as a restart would.
  closeDb();
  // A fresh library folder per test: nothing an earlier test searched is in it.
  libraryRoot = fs.mkdtempSync(path.join(dataDir, "library-"));
  seriesDir = path.join(libraryRoot, "Sample Series");
  fs.mkdirSync(seriesDir);
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: fs.mkdtempSync(path.join(dataDir, "downloads-")),
  });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        { id: 1, name: "Doujinshi", type: 0, folders: [libraryRoot] },
      ]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json(scannedChapters(seriesDir));
    if (url.endsWith(`/api/Series/${SERIES_ID}`))
      return Response.json({
        id: SERIES_ID,
        libraryId: 1,
        name: "Sample Series",
        folderPath: seriesDir,
      });
    throw new Error(`Unexpected network request: ${url}`);
  };
  received = { hitomi: [], nhentai: [], ehentai: [] };
  answers = {};
  metadataDown = new Set();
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
        if (metadataDown.has(source)) {
          // An adapter returns such a result without its metadata, unless the
          // caller asked for every result to be read with it.
          if (opts?.requireMetadata)
            throw new Error(`${source} could not read a result's metadata`);
          return {
            items: [
              {
                source,
                galleryId: "unread",
                title: "Unread [Uncensored]",
                artists: [],
                tags: [],
              },
            ],
            total: 1,
          };
        }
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

test("a second search over the same scope sends no query for copies searched recently, and counts their artists as skipped", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  archive("two.cbz", { title: "Work Two", artist: "Artist Two" });

  const first = await search();

  assert.deepEqual(sent(), {
    hitomi: [hitomi("artist_one"), hitomi("artist_two")],
    nhentai: [nhentai("Artist One"), nhentai("Artist Two")],
    ehentai: [],
  });
  assert.deepEqual(first.providers, [
    { source: "hitomi", artistsSearched: 2, limitReached: [] },
    { source: "nhentai", artistsSearched: 2, limitReached: [] },
  ]);

  const second = await search();

  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });
  assert.deepEqual(second.providers, [
    {
      source: "hitomi",
      artistsSearched: 0,
      artistsRecentlySearched: 2,
      limitReached: [],
    },
    {
      source: "nhentai",
      artistsSearched: 0,
      artistsRecentlySearched: 2,
      limitReached: [],
    },
  ]);
});

test("a copy added since the last search gets its artist searched again, while other artists stay skipped", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  archive("two.cbz", { title: "Work Two", artist: "Artist Two" });
  await search();
  sent();

  archive("three.cbz", { title: "Work Three", artist: "Artist Two" });
  const summary = await search();

  assert.deepEqual(sent(), {
    hitomi: [hitomi("artist_two")],
    nhentai: [nhentai("Artist Two")],
    ehentai: [],
  });
  assert.deepEqual(summary.providers, [
    {
      source: "hitomi",
      artistsSearched: 1,
      artistsRecentlySearched: 1,
      limitReached: [],
    },
    {
      source: "nhentai",
      artistsSearched: 1,
      artistsRecentlySearched: 1,
      limitReached: [],
    },
  ]);

  // That query covered the added copy too, so nothing is left to search.
  await search();
  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });
});

test("a copy whose title, artists or language changed is searched for again", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  archive("two.cbz", { title: "Work Two", artist: "Artist Two" });
  archive("three.cbz", { title: "Work Three", artist: "Artist Three" });
  archive("four.cbz", { title: "Work Four", artist: "Artist Four" });
  await search();
  sent();

  archive("one.cbz", { title: "Work One, Retitled", artist: "Artist One" });
  archive("two.cbz", {
    title: "Work Two",
    artist: "Artist Two",
    language: "ja",
  });
  archive("three.cbz", {
    title: "Work Three",
    artist: "Artist Three, Another Artist",
  });
  await search();

  // Artist Four's copy was left as it was.
  assert.deepEqual(sent().nhentai.toSorted(), [
    nhentai("Another Artist"),
    nhentai("Artist One"),
    nhentai("Artist Three"),
    nhentai("Artist Two", "japanese"),
  ]);
});

test("a record older than 30 days no longer causes a skip", async (t) => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  const day = 86_400_000;
  const searchedAt = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: searchedAt });
  await search();
  sent();

  t.mock.timers.setTime(searchedAt + 29 * day);
  await search();
  assert.deepEqual(sent().nhentai, []);

  t.mock.timers.setTime(searchedAt + 31 * day);
  await search();
  assert.deepEqual(sent().nhentai, [nhentai("Artist One")]);
});

test("the first search after updating from a version without rule versions covers recently searched copies once more", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  await search();
  sent();

  updateFromBeforeRuleVersions();
  const summary = await search();

  assert.deepEqual(sent(), {
    hitomi: [hitomi("artist_one")],
    nhentai: [nhentai("Artist One")],
    ehentai: [],
  });
  assert.deepEqual(summary.providers, [
    { source: "hitomi", artistsSearched: 1, limitReached: [] },
    { source: "nhentai", artistsSearched: 1, limitReached: [] },
  ]);

  await search();
  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });
});

test("each later rise of the rule's version covers recently searched copies once more", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  await search();
  sent();

  for (const rise of ["first", "second"]) {
    raiseRuleVersion();
    await search();
    assert.deepEqual(
      sent(),
      {
        hitomi: [hitomi("artist_one")],
        nhentai: [nhentai("Artist One")],
        ehentai: [],
      },
      `the search after the ${rise} rise`
    );

    await search();
    assert.deepEqual(
      sent(),
      { hitomi: [], nhentai: [], ehentai: [] },
      `the search after that, on the ${rise} rise`
    );
  }
});

test("a search cancelled after the rule's version rose continues where it stopped", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  archive("two.cbz", { title: "Work Two", artist: "Artist Two" });
  await search();
  sent();
  raiseRuleVersion();

  // Cancelled once each Doujin Provider has completed its first query.
  const cancelled = new Error("Cancelled");
  await assert.rejects(
    search({
      checkCancelled: () => {
        if (received.hitomi.length && received.nhentai.length) throw cancelled;
      },
    }),
    cancelled
  );
  // Hitomi asks about both artists at once, and both queries complete.
  assert.deepEqual(sent(), {
    hitomi: [hitomi("artist_one"), hitomi("artist_two")],
    nhentai: [nhentai("Artist One")],
    ehentai: [],
  });

  await search();

  assert.deepEqual(sent(), {
    hitomi: [],
    nhentai: [nhentai("Artist Two")],
    ehentai: [],
  });
});

test("waiting and dismissed finds survive the update, and stay as they were when they are found again", async () => {
  const one = { title: "Work One", artist: "Artist One" };
  archive("one.cbz", one);
  answers.nhentai = () => [betterEdition("nhentai", "901", one)];
  answers.hitomi = () => [betterEdition("hitomi", "801", one)];
  await search();
  dismissBetterEditionFinds([{ source: "nhentai", galleryId: "901" }]);
  const before = {
    waiting: await listBetterEditionFinds("waiting"),
    dismissed: await listBetterEditionFinds("dismissed"),
  };
  assert.deepEqual(
    [before.waiting, before.dismissed].map((finds) =>
      finds.map((find) => find.galleryId)
    ),
    [["801"], ["901"]]
  );
  sent();

  updateFromBeforeRuleVersions();
  assert.deepEqual(await listBetterEditionFinds("waiting"), before.waiting);
  assert.deepEqual(await listBetterEditionFinds("dismissed"), before.dismissed);

  const again = await search();

  assert.deepEqual(sent().nhentai, [nhentai("Artist One")]);
  assert.equal(again.newFinds, 0);
  assert.deepEqual(await listBetterEditionFinds("waiting"), before.waiting);
  assert.deepEqual(await listBetterEditionFinds("dismissed"), before.dismissed);
});

test("search everything again sends every query", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  archive("two.cbz", { title: "Work Two", artist: "Artist Two" });
  await search();
  sent();

  const summary = await search({ searchEverythingAgain: true });

  assert.deepEqual(sent(), {
    hitomi: [hitomi("artist_one"), hitomi("artist_two")],
    nhentai: [nhentai("Artist One"), nhentai("Artist Two")],
    ehentai: [],
  });
  assert.deepEqual(summary.providers, [
    { source: "hitomi", artistsSearched: 2, limitReached: [] },
    { source: "nhentai", artistsSearched: 2, limitReached: [] },
  ]);
});

test("a search for one series sends its queries even when its copies were searched recently", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  await search();
  sent();

  const summary = await search({ scope: seriesScope(SERIES_ID) });

  assert.deepEqual(sent(), {
    hitomi: [hitomi("artist_one")],
    nhentai: [nhentai("Artist One")],
    ehentai: [],
  });
  assert.deepEqual(summary.providers, [
    { source: "hitomi", artistsSearched: 1, limitReached: [] },
    { source: "nhentai", artistsSearched: 1, limitReached: [] },
  ]);
});

test("what a search for one series covered is skipped by a later search that honours the memory", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  await search({ scope: seriesScope(SERIES_ID) });
  sent();

  await search();

  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });
});

test("a query that failed leaves its copies unrecorded, so the next search sends it again", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  archive("two.cbz", { title: "Work Two", artist: "Artist Two" });
  archive("three.cbz", { title: "Work Three", artist: "Artist Three" });
  answers.hitomi = (query) => {
    if (query === hitomi("artist_three"))
      throw new Error("Hitomi.la is unavailable");
    return [];
  };
  // Whether the search as a whole fails or goes on is not this test's subject.
  await search().catch(() => {});
  // Hitomi's lane sends its queries one after another: Artist One's completed first.
  assert.deepEqual(sent().hitomi.slice(0, 2), [
    hitomi("artist_one"),
    hitomi("artist_three"),
  ]);

  answers.hitomi = () => [];
  await search();

  const again = sent().hitomi;
  assert.ok(
    again.includes(hitomi("artist_three")),
    "the failed query is sent again"
  );
  assert.ok(
    !again.includes(hitomi("artist_one")),
    "the completed query is not"
  );
});

test("a query whose results could not all be read with their metadata is a failed query, so the next search sends it again", async () => {
  archive("one.cbz", { title: "Work One", artist: "Artist One" });
  metadataDown.add("hitomi");

  const first = await search();

  assert.deepEqual(first.providers, [
    { source: "hitomi", artistsSearched: 0, limitReached: [], failed: 1 },
    { source: "nhentai", artistsSearched: 1, limitReached: [] },
  ]);
  sent();
  metadataDown.clear();

  await search();

  assert.deepEqual(sent(), {
    hitomi: [hitomi("artist_one")],
    nhentai: [],
    ehentai: [],
  });
});

test("the search after a Doujin Provider stopped sends only the queries that provider left", async () => {
  for (const letter of ["A", "B", "C", "D", "E"])
    archive(`${letter}.cbz`, {
      title: `Work ${letter}`,
      artist: `Artist ${letter}`,
    });
  // Three failed queries in a row stop nHentai's lane before Artist E, whose
  // query may be out already: it doesn't count then.
  answers.nhentai = (query) => {
    if (/Artist [BCD]/.test(query)) throw new Error("nHentai is unavailable");
    return [];
  };
  const first = await search();
  assert.deepEqual(first.providers[1].stopped, {
    reason: "3 queries in a row failed",
    artistsLeft: 4,
  });
  assert.deepEqual(sent().nhentai.slice(0, 4), [
    nhentai("Artist A"),
    nhentai("Artist B"),
    nhentai("Artist C"),
    nhentai("Artist D"),
  ]);

  answers.nhentai = () => [];
  const second = await search();

  assert.deepEqual(sent(), {
    hitomi: [],
    nhentai: [
      nhentai("Artist B"),
      nhentai("Artist C"),
      nhentai("Artist D"),
      nhentai("Artist E"),
    ],
    ehentai: [],
  });
  assert.deepEqual(second.providers, [
    {
      source: "hitomi",
      artistsSearched: 0,
      artistsRecentlySearched: 5,
      limitReached: [],
    },
    {
      source: "nhentai",
      artistsSearched: 4,
      artistsRecentlySearched: 1,
      limitReached: [],
    },
  ]);
});

test("the daily maintenance forgets copies that no longer exist", async () => {
  const one = { title: "Work One", artist: "Artist One" };
  const file = archive("one.cbz", one);
  archive("two.cbz", { title: "Work Two", artist: "Artist Two" });
  await search();
  sent();
  /** Delete the copy and let a search notice it is gone. */
  const deleteCopy = async () => {
    fs.rmSync(file);
    invalidateDuplicateLibrary();
    await search();
  };

  // Without maintenance in between, the copy put back unchanged is still remembered.
  await deleteCopy();
  archive("one.cbz", one);
  await search();
  assert.deepEqual(sent().nhentai, []);

  await deleteCopy();
  await pruneBetterEditionSearch();
  archive("one.cbz", one);
  await search();
  assert.deepEqual(sent().nhentai, [nhentai("Artist One")]);
});

test("a cancelled search continues where it stopped, even between two artists of one copy", async () => {
  archive("shared.cbz", {
    title: "A Shared Work",
    artist: "Artist One, Artist Two",
  });
  // Cancelled once each Doujin Provider has completed its first query.
  const cancelled = new Error("Cancelled");
  await assert.rejects(
    search({
      checkCancelled: () => {
        if (received.hitomi.length && received.nhentai.length) throw cancelled;
      },
    }),
    cancelled
  );
  // Hitomi asks about both artists at once, and both queries complete.
  assert.deepEqual(sent(), {
    hitomi: [hitomi("artist_one"), hitomi("artist_two")],
    nhentai: [nhentai("Artist One")],
    ehentai: [],
  });

  await search();

  assert.deepEqual(sent(), {
    hitomi: [],
    nhentai: [nhentai("Artist Two")],
    ehentai: [],
  });
});

test("a query's finds are stored and its copies remembered, so the next search skips it and keeps the finds", async () => {
  const one = { title: "Work One", artist: "Artist One" };
  archive("one.cbz", one);
  answers.nhentai = () => [betterEdition("nhentai", "901", one)];

  const first = await search();

  assert.equal(first.newFinds, 1);
  assert.deepEqual(await found(), ["nhentai:901"]);
  sent();

  const second = await search();

  assert.deepEqual(sent(), { hitomi: [], nhentai: [], ehentai: [] });
  assert.equal(second.newFinds, 0);
  assert.deepEqual(await found(), ["nhentai:901"]);
});

test("a query whose finds cannot all be stored keeps none of them and is not remembered, so the next search sends it again", async () => {
  const one = { title: "Work One", artist: "Artist One" };
  archive("one.cbz", one);
  archive("two.cbz", { title: "Work Two", artist: "Artist Two" });
  answers.nhentai = (query) =>
    query === nhentai("Artist One")
      ? [
          betterEdition("nhentai", "901", one),
          betterEdition("nhentai", "902", one),
        ]
      : [];
  // The first find of the query is written, the second is refused.
  failWrites("better_edition_finds", "NEW.gallery_id = '902'");

  await assert.rejects(search(), /disk I\/O error/);

  assert.deepEqual(await found(), []);
  assert.ok(sent().nhentai.includes(nhentai("Artist One")));

  allowWrites("better_edition_finds");
  const again = await search();

  assert.ok(
    sent().nhentai.includes(nhentai("Artist One")),
    "the query whose finds were lost is sent again"
  );
  assert.equal(again.newFinds, 2);
  assert.deepEqual(await found(), ["nhentai:901", "nhentai:902"]);
});

test("a query whose copies cannot be remembered stores none of its finds", async () => {
  const one = { title: "Work One", artist: "Artist One" };
  archive("one.cbz", one);
  answers.nhentai = () => [betterEdition("nhentai", "901", one)];
  failWrites("better_edition_searched");

  await assert.rejects(search(), /disk I\/O error/);

  assert.deepEqual(await found(), []);
  sent();

  allowWrites("better_edition_searched");
  const again = await search();

  assert.deepEqual(sent().nhentai, [nhentai("Artist One")]);
  assert.equal(again.newFinds, 1);
  assert.deepEqual(await found(), ["nhentai:901"]);
});

test("a cancelled search keeps the finds of its completed queries, and the next search sends only the queries left", async () => {
  const one = { title: "Work One", artist: "Artist One" };
  const two = { title: "Work Two", artist: "Artist Two" };
  archive("one.cbz", one);
  archive("two.cbz", two);
  answers.nhentai = (query) =>
    query === nhentai("Artist One")
      ? [betterEdition("nhentai", "901", one)]
      : [betterEdition("nhentai", "902", two)];
  // Cancelled once each Doujin Provider has completed its first query.
  const cancelled = new Error("Cancelled");
  await assert.rejects(
    search({
      checkCancelled: () => {
        if (received.hitomi.length && received.nhentai.length) throw cancelled;
      },
    }),
    cancelled
  );
  assert.deepEqual(await found(), ["nhentai:901"]);
  sent();

  const resumed = await search();

  // Hitomi had asked about both artists at once, and both queries completed.
  assert.deepEqual(sent(), {
    hitomi: [],
    nhentai: [nhentai("Artist Two")],
    ehentai: [],
  });
  assert.equal(resumed.newFinds, 1);
  assert.deepEqual(await found(), ["nhentai:901", "nhentai:902"]);
});

test("the Task command takes a search-everything-again flag, and refuses one that is not true or false", () => {
  assert.deepEqual(
    parseJobCommand("find-better-editions", {
      seriesId: SERIES_ID,
      searchEverythingAgain: true,
    }),
    {
      type: "find-better-editions",
      payload: { seriesId: SERIES_ID, searchEverythingAgain: true },
    }
  );
  assert.throws(
    () =>
      parseJobCommand("find-better-editions", {
        seriesId: SERIES_ID,
        searchEverythingAgain: "yes",
      }),
    /^Error: searchEverythingAgain must be true or false$/
  );
});
