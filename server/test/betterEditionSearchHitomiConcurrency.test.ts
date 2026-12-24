/**
 * A Better Edition Search's Hitomi lane sends several artist queries at once.
 * Hitomi is a stand-in whose every query waits until the test answers it, so
 * the test decides the order the answers arrive in. Whatever that order, the
 * lane accepts the answers in the order its queries were planned: failures in
 * a row are counted in that order, and only accepted answers are stored and
 * remembered.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { BetterEditionSearchProgress } from "../src/contracts/betterEditionSearchProgress.js";
import type { DoujinSearchResult } from "../src/downloader/types.js";
import type { BetterEditionSearchScope } from "../src/services/betterEditionSearch.js";
import { scannedChapters } from "./helpers/kavita.js";
import { until } from "./helpers/waiting.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-hitomi-concurrency-")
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
const { buildZip } = await import("../src/downloader/zip.js");
initDb();

const SERIES_ID = 42;
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
let libraryRoot = "";
let seriesDir = "";

/** A query Hitomi received and has not answered yet, until the test answers it. */
interface HitomiQuery {
  /** The artist's letter: `A` for `Artist A`. */
  letter: string;
  signal?: AbortSignal;
  settled: boolean;
  /** Answer with the artist's Better Edition, and a total when there are more. */
  succeed(total?: number): void;
  fail(): void;
  /** Give up the way an adapter does when its signal was aborted. */
  abort(): void;
}

/** Every query Hitomi received, in the order it was sent. */
let hitomiQueries: HitomiQuery[];
/** The most Hitomi queries that were waiting for an answer at one time. */
let mostAtOnce: number;
/** The most nHentai queries that were waiting for an answer at one time. */
let mostNhentaiAtOnce: number;

const unanswered = () => hitomiQueries.filter((query) => !query.settled);
const queryFor = (letter: string) => {
  const query = hitomiQueries.find((sent) => sent.letter === letter);
  assert.ok(query, `Hitomi was not asked about Artist ${letter}`);
  return query;
};
const lettersSent = () => hitomiQueries.map((query) => query.letter);

/** One censored Owned Copy per artist in the series: `Artist A`, `Artist B`, … */
function copiesByArtists(count: number): void {
  for (let index = 0; index < count; index++) {
    const artist = `Artist ${String.fromCodePoint(65 + index)}`;
    fs.writeFileSync(
      path.join(seriesDir, `${artist}.cbz`),
      buildZip([
        {
          name: "ComicInfo.xml",
          data: Buffer.from(
            `<ComicInfo><Title>Work by ${artist}</Title><Artist>${artist}</Artist><LanguageISO>en</LanguageISO></ComicInfo>`
          ),
        },
        { name: "001.jpg", data: Buffer.from("image") },
      ])
    );
  }
  invalidateDuplicateLibrary();
}

function betterEdition(letter: string): DoujinSearchResult {
  return {
    source: "hitomi",
    galleryId: letter,
    title: `Work by Artist ${letter} [Uncensored]`,
    artists: [`Artist ${letter}`],
    language: "english",
    pageCount: 1,
    tags: [],
  };
}

/** The series' archives as a scope that honours the memory, as a search over libraries does. */
const remembering = (): BetterEditionSearchScope => ({
  ...seriesScope(SERIES_ID),
  honoursMemory: true,
});

interface Run {
  warnings: string[];
  progress: BetterEditionSearchProgress[];
  outcome: ReturnType<typeof runBetterEditionSearch>;
  /** Whether the search has settled. */
  settled: () => boolean;
}

function search(
  options: Partial<Parameters<typeof runBetterEditionSearch>[0]> = {}
): Run {
  const warnings: string[] = [];
  const progress: BetterEditionSearchProgress[] = [];
  let settled = false;
  const outcome = runBetterEditionSearch({
    scope: remembering(),
    log: (level, message) => {
      if (level === "warn") warnings.push(message);
    },
    onProgress: (report) => progress.push(report),
    ...options,
  });
  outcome.then(
    () => (settled = true),
    () => (settled = true)
  );
  return { warnings, progress, outcome, settled: () => settled };
}

/** Let every answer already given be read and stored. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const found = async () =>
  (await listBetterEditionFinds())
    .map((find) => `${find.source}:${find.galleryId}`)
    .toSorted();

const hitomiProgress = (run: Run) =>
  run.progress.at(-1)?.lanes.find((lane) => lane.source === "hitomi");

beforeEach(() => {
  for (const table of [
    schema.keyValueStore,
    schema.betterEditionFinds,
    schema.betterEditionSearched,
  ])
    getDb().delete(table).run();
  // Reopening drops in-memory duplicate state, as a restart would.
  closeDb();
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
  hitomiQueries = [];
  mostAtOnce = 0;
  mostNhentaiAtOnce = 0;
  let nhentaiAtOnce = 0;
  doujinProviders.hitomi = {
    ...originalProviders.hitomi,
    // No images to compare: these tests are about the queries.
    getSmallPages: undefined,
    searchPage(query, _offset, _limit, _sort, opts) {
      const letter = /artist:artist_(\w)/i.exec(query)?.[1].toUpperCase();
      assert.ok(letter, `an artist query: ${query}`);
      return new Promise((resolve, reject) => {
        const sent: HitomiQuery = {
          letter,
          signal: opts?.signal,
          settled: false,
          succeed(total = 1) {
            sent.settled = true;
            resolve({ items: [betterEdition(letter)], total });
          },
          fail() {
            sent.settled = true;
            reject(new Error("The search host did not answer"));
          },
          abort() {
            sent.settled = true;
            reject(
              new DOMException("This operation was aborted", "AbortError")
            );
          },
        };
        hitomiQueries.push(sent);
        mostAtOnce = Math.max(mostAtOnce, unanswered().length);
      });
    },
  };
  doujinProviders.nhentai = {
    ...originalProviders.nhentai,
    async searchPage() {
      mostNhentaiAtOnce = Math.max(mostNhentaiAtOnce, ++nhentaiAtOnce);
      await new Promise((resolve) => setTimeout(resolve, 2));
      nhentaiAtOnce--;
      return { items: [], total: 0 };
    },
  };
});
afterEach(() => {
  Object.assign(doujinProviders, originalProviders);
  globalThis.fetch = originalFetch;
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("Hitomi and nHentai are each sent three artist queries at once, never more", async () => {
  copiesByArtists(5);

  const run = search();
  await until(() => hitomiQueries.length === 3, "three Hitomi queries");
  await settle();
  assert.deepEqual(lettersSent(), ["A", "B", "C"], "no fourth query yet");
  queryFor("A").succeed();
  await until(() => hitomiQueries.length === 4, "the fourth query");
  queryFor("C").succeed();
  queryFor("B").succeed();
  await until(() => hitomiQueries.length === 5, "the fifth query");
  queryFor("D").succeed();
  queryFor("E").succeed();
  const summary = await run.outcome;

  assert.deepEqual(lettersSent(), ["A", "B", "C", "D", "E"]);
  assert.equal(mostAtOnce, 3);
  assert.equal(mostNhentaiAtOnce, 3);
  assert.deepEqual(await found(), [
    "hitomi:A",
    "hitomi:B",
    "hitomi:C",
    "hitomi:D",
    "hitomi:E",
  ]);
  assert.deepEqual(summary.providers[0], {
    source: "hitomi",
    artistsSearched: 5,
    limitReached: [],
  });
});

test("failures in a row are counted in planned order, so a success that answers late still breaks the run", async () => {
  copiesByArtists(6);

  const run = search();
  await until(() => hitomiQueries.length === 3, "three Hitomi queries");
  // A and B fail; C is slow, and D fails before C answers.
  queryFor("A").fail();
  queryFor("B").fail();
  await until(() => hitomiQueries.length >= 4, "the query for D");
  queryFor("D").fail();
  await settle();
  queryFor("C").succeed();
  await until(() => hitomiQueries.length === 6, "every query");
  queryFor("E").succeed();
  queryFor("F").succeed();
  const summary = await run.outcome;

  assert.deepEqual(lettersSent(), ["A", "B", "C", "D", "E", "F"]);
  assert.deepEqual(await found(), ["hitomi:C", "hitomi:E", "hitomi:F"]);
  assert.deepEqual(summary.providers[0], {
    source: "hitomi",
    artistsSearched: 3,
    limitReached: [],
    failed: 3,
  });
  assert.deepEqual(run.warnings, [
    "Hitomi.la: the search for Artist A (english) failed: The search host did not answer",
    "Hitomi.la: the search for Artist B (english) failed: The search host did not answer",
    "Hitomi.la: the search for Artist D (english) failed: The search host did not answer",
  ]);
});

test("three failures in a row in planned order stop Hitomi, and an answer beyond them is left for the next search", async () => {
  copiesByArtists(5);

  const first = search();
  await until(() => hitomiQueries.length === 3, "three Hitomi queries");
  queryFor("A").fail();
  queryFor("B").fail();
  await until(() => hitomiQueries.length === 5, "the queries for D and E");
  // D answers, with more results than the limit, before C fails.
  queryFor("D").succeed(150);
  await settle();
  queryFor("C").fail();
  await settle();
  assert.equal(first.settled(), false, "E has not settled yet");
  queryFor("E").succeed();
  const summary = await first.outcome;

  assert.deepEqual(await found(), []);
  assert.deepEqual(summary.providers[0], {
    source: "hitomi",
    artistsSearched: 0,
    limitReached: [],
    failed: 3,
    stopped: { reason: "3 queries in a row failed", artistsLeft: 5 },
  });
  assert.equal(
    first.warnings.at(-1),
    "Hitomi.la stopped: 3 queries in a row failed; 5 artists left for the next search"
  );
  assert.deepEqual(hitomiProgress(first), {
    source: "hitomi",
    state: "stopped",
    artistsDone: 3,
    artistsTotal: 5,
    reason: "3 queries in a row failed",
  });
  assert.deepEqual(
    summary.providers.find((lane) => lane.source === "nhentai"),
    { source: "nhentai", artistsSearched: 5, limitReached: [] },
    "the other Doujin Provider searched every artist"
  );

  hitomiQueries = [];
  const second = search();
  await until(() => hitomiQueries.length === 3, "the next search's queries");
  for (const letter of ["A", "B", "C"]) queryFor(letter).succeed();
  await until(() => hitomiQueries.length === 5, "every query");
  queryFor("D").succeed();
  queryFor("E").succeed();
  await second.outcome;

  assert.deepEqual(lettersSent(), ["A", "B", "C", "D", "E"]);
  assert.deepEqual(await found(), [
    "hitomi:A",
    "hitomi:B",
    "hitomi:C",
    "hitomi:D",
    "hitomi:E",
  ]);
});

test("cancelling sends nothing more, aborts the queries waiting, and settles only once they have; the next search sends what was left", async () => {
  copiesByArtists(5);
  const controller = new AbortController();

  const run = search({
    signal: controller.signal,
    checkCancelled: () => {
      if (controller.signal.aborted) throw new Error("The Task was cancelled");
    },
  });
  await until(() => hitomiQueries.length === 3, "three Hitomi queries");
  queryFor("A").succeed();
  await until(() => hitomiQueries.length === 4, "the query for D");
  await until(
    async () => (await found()).length === 1,
    "A's find to be stored"
  );
  controller.abort();
  await settle();
  assert.deepEqual(
    unanswered().map((query) => query.signal?.aborted),
    [true, true, true],
    "every query waiting was told"
  );
  queryFor("B").abort();
  queryFor("D").abort();
  await settle();
  assert.equal(run.settled(), false, "C has not settled yet");
  queryFor("C").abort();
  await assert.rejects(run.outcome, /The Task was cancelled/);

  assert.deepEqual(lettersSent(), ["A", "B", "C", "D"], "E was never sent");
  assert.deepEqual(run.warnings, [], "a cancelled query is not a failed one");
  assert.deepEqual(await found(), ["hitomi:A"]);

  hitomiQueries = [];
  const next = search();
  await until(() => hitomiQueries.length === 3, "the next search's queries");
  for (const letter of ["B", "C", "D"]) queryFor(letter).succeed();
  await until(() => hitomiQueries.length === 4, "every query");
  queryFor("E").succeed();
  await next.outcome;

  assert.deepEqual(lettersSent(), ["B", "C", "D", "E"]);
  assert.deepEqual(await found(), [
    "hitomi:A",
    "hitomi:B",
    "hitomi:C",
    "hitomi:D",
    "hitomi:E",
  ]);
});

test("an answer that arrives early is stored and reported once the queries planned before it are", async () => {
  copiesByArtists(3);

  const run = search();
  await until(() => hitomiQueries.length === 3, "three Hitomi queries");
  queryFor("C").succeed();
  queryFor("B").succeed();
  await settle();
  assert.deepEqual(await found(), []);
  assert.equal(hitomiProgress(run)?.artistsDone, 0);
  assert.equal(run.progress.at(-1)?.newFinds, 0);
  queryFor("A").succeed();
  await run.outcome;

  assert.deepEqual(await found(), ["hitomi:A", "hitomi:B", "hitomi:C"]);
  assert.deepEqual(
    run.progress
      .map((report) => report.lanes.find((lane) => lane.source === "hitomi"))
      .map((lane) => `${lane?.state} ${lane?.artistsDone}`)
      // nHentai's reports repeat where Hitomi stands.
      .filter((step, index, steps) => step !== steps[index - 1]),
    ["searching 0", "searching 1", "searching 2", "searching 3", "done 3"],
    "Hitomi's artists are reported done one by one, in planned order"
  );
});

test("a slow query holds up no other: whenever one of the three is answered the next is sent, and answers are still accepted in planned order", async () => {
  copiesByArtists(5);

  const run = search();
  await until(() => hitomiQueries.length === 3, "three Hitomi queries");
  // A is slow; B and C answer.
  queryFor("B").succeed();
  await until(
    () => hitomiQueries.length === 4,
    "the query for D, A unanswered"
  );
  queryFor("C").succeed();
  await until(
    () => hitomiQueries.length === 5,
    "the query for E, A unanswered"
  );
  queryFor("D").succeed();
  queryFor("E").succeed();
  await settle();
  assert.deepEqual(await found(), [], "nothing is accepted before A");
  assert.equal(hitomiProgress(run)?.artistsDone, 0);
  queryFor("A").succeed();
  await run.outcome;

  assert.equal(mostAtOnce, 3);
  assert.deepEqual(await found(), [
    "hitomi:A",
    "hitomi:B",
    "hitomi:C",
    "hitomi:D",
    "hitomi:E",
  ]);
});

test("while a slow query holds up Hitomi, nothing is sent past three later queries that failed in a row", async () => {
  copiesByArtists(7);

  const run = search();
  await until(() => hitomiQueries.length === 3, "three Hitomi queries");
  // A is slow; B, C and D fail one after another, so Hitomi stops at D at the latest.
  queryFor("B").fail();
  await until(() => hitomiQueries.length === 4, "the query for D");
  queryFor("C").fail();
  await until(() => hitomiQueries.length === 5, "the query for E");
  queryFor("D").fail();
  await settle();
  assert.deepEqual(lettersSent(), ["A", "B", "C", "D", "E"]);
  queryFor("A").succeed();
  queryFor("E").succeed();
  const summary = await run.outcome;

  assert.deepEqual(
    lettersSent(),
    ["A", "B", "C", "D", "E"],
    "F and G were never sent"
  );
  assert.deepEqual(await found(), ["hitomi:A"]);
  assert.deepEqual(summary.providers[0], {
    source: "hitomi",
    artistsSearched: 1,
    limitReached: [],
    failed: 3,
    stopped: { reason: "3 queries in a row failed", artistsLeft: 6 },
  });
});
