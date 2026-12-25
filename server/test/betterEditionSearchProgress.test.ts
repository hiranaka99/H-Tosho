import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { BetterEditionSearchProgress } from "../src/contracts/betterEditionSearchProgress.js";
import type { DoujinSource } from "../src/contracts/doujin.js";
import type { DoujinSearchResult } from "../src/downloader/types.js";
import type { BetterEditionSearchScope } from "../src/services/betterEditionSearch.js";
import { scannedChapters } from "./helpers/kavita.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-search-progress-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { runBetterEditionSearch, seriesScope } =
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
const { readJson } = await import("./helpers/json.js");
const { settledTask, until } = await import("./helpers/waiting.js");
const {
  describeLaneProgress,
  readBetterEditionSearchProgress,
  totalBetterEditionProgress,
} = await import("../src/contracts/betterEditionSearchProgress.js");
initDb();
jobQueue.registerHandler(runJob);

const SERIES_ID = 42;
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
/** The Kavita library's folder and the searched series' folder inside it. */
let libraryRoot = "";
let seriesDir = "";
/** The queries each stand-in Doujin Provider received, in order. */
let received: Record<DoujinSource, string[]>;
/** What each stand-in answers a query with; a stand-in that throws fails the query. */
let answers: Partial<
  Record<
    DoujinSource,
    (
      query: string,
      signal?: AbortSignal
    ) => DoujinSearchResult[] | Promise<DoujinSearchResult[]>
  >
>;

/** A real archive with ComicInfo metadata, in the searched series. */
function archive(
  name: string,
  fields: { title: string; artist: string; language?: string }
): string {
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

/** One Owned Copy per artist: `Artist A`, `Artist B`, … */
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
  return (query: string): DoujinSearchResult[] => {
    // Hitomi writes the artist as `artist_a`, nHentai as "Artist A".
    const letter = /artist:"?artist[ _](\w)/i.exec(query)?.[1].toUpperCase();
    const artist = `Artist ${letter}`;
    if (failing.includes(artist))
      throw new Error("The search host did not answer");
    return [
      {
        source,
        galleryId: `${letter}`,
        title: `Work by ${artist} [Uncensored]`,
        artists: [artist],
        language: "english",
        pageCount: 20,
        tags: [],
      },
    ];
  };
}

/**
 * The series' archives as a scope that honours the memory, the way a search
 * over libraries does. A search for one series never does.
 */
const remembering = (): BetterEditionSearchScope => ({
  ...seriesScope(SERIES_ID),
  honoursMemory: true,
});

/** Run a search and keep every progress report it made, in order. */
async function searchReporting(
  options: Partial<Parameters<typeof runBetterEditionSearch>[0]> = {}
) {
  const reports: BetterEditionSearchProgress[] = [];
  const summary = await runBetterEditionSearch({
    scope: seriesScope(SERIES_ID),
    log: () => {},
    // A report is a snapshot: keep it as it was when it was made.
    onProgress: (progress) => reports.push(structuredClone(progress)),
    ...options,
  });
  return { reports, summary };
}

/** E-Hentai's lane in every search here: no E-Hentai account is saved, so it sends no query. */
const EHENTAI_SKIPPED = {
  source: "ehentai",
  state: "skipped",
  artistsDone: 0,
  artistsTotal: 0,
  reason: "no E-Hentai account is saved",
};

/** Start a search of the series the way the web does, and return its Task's ID. */
async function startedTaskId(): Promise<number> {
  const response = await api.request("/doujin/better-editions/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seriesId: SERIES_ID }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  const body = await readJson(response);
  assert.equal(typeof body.id, "number");
  return body.id as number;
}

/** The search's Task as the Better editions tab reads it. */
const searchStatus = async () =>
  readJson(await api.request("/doujin/better-editions/search"));

const settled = (id: number) =>
  settledTask(() => jobQueue.get(id), `Task ${id}`);

beforeEach(() => {
  for (const table of [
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
        const all = (await answers[source]?.(query, opts?.signal)) ?? [];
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

test("each Doujin Provider reports its own progress, which advances as its artists complete", async () => {
  copiesByArtists(3);
  // Hitomi is slow: its first answer waits until nHentai has searched every artist.
  const slow = Promise.withResolvers<void>();
  const hitomi = failingFor("hitomi");
  answers.hitomi = async (query) => {
    await slow.promise;
    return hitomi(query);
  };
  answers.nhentai = failingFor("nhentai");
  const reports: BetterEditionSearchProgress[] = [];

  const search = runBetterEditionSearch({
    scope: seriesScope(SERIES_ID),
    log: () => {},
    onProgress: (progress) => reports.push(structuredClone(progress)),
  });
  await until(
    () => reports.at(-1)?.lanes[1]?.state === "done",
    "nHentai to finish"
  );

  // Before a query completes, every Doujin Provider has all its artists ahead of it.
  assert.deepEqual(reports[0], {
    lanes: [
      { source: "hitomi", state: "searching", artistsDone: 0, artistsTotal: 3 },
      {
        source: "nhentai",
        state: "searching",
        artistsDone: 0,
        artistsTotal: 3,
      },
      EHENTAI_SKIPPED,
    ],
    newFinds: 0,
  });
  // The slow one has not moved while the other finished.
  assert.deepEqual(reports.at(-1), {
    lanes: [
      { source: "hitomi", state: "searching", artistsDone: 0, artistsTotal: 3 },
      { source: "nhentai", state: "done", artistsDone: 3, artistsTotal: 3 },
      EHENTAI_SKIPPED,
    ],
    newFinds: 3,
  });
  assert.deepEqual(
    [...new Set(reports.map((report) => report.lanes[1].artistsDone))],
    [0, 1, 2, 3]
  );

  slow.resolve();
  const summary = await search;

  assert.deepEqual(reports.at(-1), {
    lanes: [
      { source: "hitomi", state: "done", artistsDone: 3, artistsTotal: 3 },
      { source: "nhentai", state: "done", artistsDone: 3, artistsTotal: 3 },
      EHENTAI_SKIPPED,
    ],
    newFinds: 6,
  });
  assert.equal(summary.newFinds, 6);
});

test("an artist searched in two languages counts as one artist, done once both queries were sent", async () => {
  archive("english.cbz", { title: "Work One", artist: "Sample Artist" });
  archive("japanese.cbz", {
    title: "Work Two",
    artist: "Sample Artist",
    language: "ja",
  });
  // nHentai's second query for the artist waits.
  const second = Promise.withResolvers<DoujinSearchResult[]>();
  answers.nhentai = (query) =>
    query.includes("japanese") ? second.promise : [];
  const reports: BetterEditionSearchProgress[] = [];

  const search = runBetterEditionSearch({
    scope: seriesScope(SERIES_ID),
    log: () => {},
    onProgress: (progress) => reports.push(structuredClone(progress)),
  });
  await until(
    () =>
      received.nhentai.length === 2 &&
      reports.at(-1)?.lanes[0].state === "done",
    "nHentai's second query and Hitomi's last report"
  );

  assert.deepEqual(reports.at(-1)?.lanes[1], {
    source: "nhentai",
    state: "searching",
    artistsDone: 0,
    artistsTotal: 1,
  });

  second.resolve([]);
  await search;

  assert.deepEqual(reports.at(-1)?.lanes, [
    { source: "hitomi", state: "done", artistsDone: 1, artistsTotal: 1 },
    { source: "nhentai", state: "done", artistsDone: 1, artistsTotal: 1 },
    EHENTAI_SKIPPED,
  ]);
});

test("a failed query still gets its artist done, and a Doujin Provider that stops says where and why", async () => {
  copiesByArtists(6);
  answers.hitomi = failingFor("hitomi", ["Artist B"]);
  answers.nhentai = failingFor("nhentai", ["Artist B", "Artist C", "Artist D"]);

  const { reports } = await searchReporting();

  assert.deepEqual(reports.at(-1), {
    lanes: [
      { source: "hitomi", state: "done", artistsDone: 6, artistsTotal: 6 },
      {
        source: "nhentai",
        state: "stopped",
        artistsDone: 4,
        artistsTotal: 6,
        reason: "3 queries in a row failed",
      },
      EHENTAI_SKIPPED,
    ],
    newFinds: 6,
  });
});

test("a Doujin Provider with nothing to search is reported as skipped with the reason, not as zero progress", async () => {
  copiesByArtists(2);
  // The first search leaves nHentai one artist to search; Hitomi searched both.
  answers.nhentai = failingFor("nhentai", ["Artist B"]);
  await searchReporting({ scope: remembering() });
  answers.nhentai = failingFor("nhentai");

  const { reports } = await searchReporting({ scope: remembering() });

  assert.deepEqual(reports[0].lanes, [
    {
      source: "hitomi",
      state: "skipped",
      artistsDone: 0,
      artistsTotal: 0,
      reason: "every artist was searched in the last 30 days",
    },
    { source: "nhentai", state: "searching", artistsDone: 0, artistsTotal: 1 },
    EHENTAI_SKIPPED,
  ]);
  assert.deepEqual(reports.at(-1)?.lanes, [
    reports[0].lanes[0],
    { source: "nhentai", state: "done", artistsDone: 1, artistsTotal: 1 },
    EHENTAI_SKIPPED,
  ]);
  assert.deepEqual(received.hitomi.length, 2, "Hitomi got no query this time");
});

test("with no copies to search for, every Doujin Provider is skipped and says so", async () => {
  // Already uncensored: nothing to look for.
  archive("uncensored.cbz", {
    title: "Work One [Uncensored]",
    artist: "Sample Artist",
  });

  const { reports } = await searchReporting();

  assert.deepEqual(reports, [
    {
      lanes: [
        ...(["hitomi", "nhentai"] as const).map((source) => ({
          source,
          state: "skipped",
          artistsDone: 0,
          artistsTotal: 0,
          reason: "there are no copies to search for",
        })),
        EHENTAI_SKIPPED,
      ],
      newFinds: 0,
    },
  ]);
});

test("the search's Task carries each Doujin Provider's progress while it runs, and still after it completes", async () => {
  copiesByArtists(2);
  answers.hitomi = failingFor("hitomi");
  // nHentai is on its first artist until the test lets it answer.
  const slow = Promise.withResolvers<void>();
  const nhentai = failingFor("nhentai");
  answers.nhentai = async (query) => {
    await slow.promise;
    return nhentai(query);
  };

  const id = await startedTaskId();
  await until(
    () => jobQueue.get(id)?.progressCurrent === 2,
    "Hitomi to finish"
  );

  const running = await searchStatus();
  assert.equal(running.id, id);
  assert.equal(running.status, "running");
  assert.deepEqual(running.progressDetail, {
    lanes: [
      { source: "hitomi", state: "done", artistsDone: 2, artistsTotal: 2 },
      {
        source: "nhentai",
        state: "searching",
        artistsDone: 0,
        artistsTotal: 2,
      },
      EHENTAI_SKIPPED,
    ],
    newFinds: 2,
  });
  // The Task's own progress counts every Doujin Provider's artists.
  assert.deepEqual([running.progressCurrent, running.progressTotal], [2, 4]);
  // The Tasks page reads the same Task.
  const onTasksPage = await readJson(await api.request(`/jobs/${id}`));
  assert.deepEqual(
    (onTasksPage.job as Record<string, unknown>).progressDetail,
    running.progressDetail
  );

  slow.resolve();
  assert.equal((await settled(id)).status, "completed");

  const completed = await searchStatus();
  assert.deepEqual(completed.progressDetail, {
    lanes: [
      { source: "hitomi", state: "done", artistsDone: 2, artistsTotal: 2 },
      { source: "nhentai", state: "done", artistsDone: 2, artistsTotal: 2 },
      EHENTAI_SKIPPED,
    ],
    newFinds: 4,
  });
  assert.deepEqual(
    [completed.progressCurrent, completed.progressTotal],
    [4, 4]
  );
});

test("whenever the Better editions tab reads a running search, its counts and its Doujin Providers' progress come from the same report", async () => {
  copiesByArtists(6);
  /** The search's status as the tab read it while a Doujin Provider worked on each query. */
  const seen: Record<string, unknown>[] = [];
  for (const source of ["hitomi", "nhentai"] as const) {
    const answer = failingFor(source);
    answers[source] = async (query) => {
      // The Doujin Provider takes a moment to answer, as a real one does.
      await new Promise((resolve) => setTimeout(resolve, 10));
      seen.push(await searchStatus());
      return answer(query);
    };
  }

  assert.equal((await settled(await startedTaskId())).status, "completed");

  const reported = seen.filter((status) => "progressDetail" in status);
  assert.ok(reported.length >= 4, `${reported.length} reports read`);
  for (const status of reported) {
    const { lanes } = status.progressDetail as BetterEditionSearchProgress;
    // The Task's counts are every Doujin Provider's artists, done and to do.
    const sum = (key: "artistsDone" | "artistsTotal") =>
      lanes.reduce((total, lane) => total + lane[key], 0);
    assert.deepEqual(
      [status.progressCurrent, status.progressTotal],
      [sum("artistsDone"), sum("artistsTotal")]
    );
  }
  assert.ok(
    new Set(reported.map((status) => status.progressCurrent)).size > 1,
    "the tab saw the search move on"
  );
});

test("a cancelled search's Task keeps the progress it reached and its count of new finds", async () => {
  copiesByArtists(2);
  answers.hitomi = failingFor("hitomi");
  // nHentai is waiting on the network when the Task is cancelled.
  answers.nhentai = (_query, signal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener(
        "abort",
        () =>
          reject(new DOMException("This operation was aborted", "AbortError")),
        { once: true }
      );
    });
  const id = await startedTaskId();
  await until(
    () => jobQueue.get(id)?.progressCurrent === 2,
    "Hitomi to finish"
  );

  await api.request(`/jobs/${id}/cancel`, { method: "POST" });
  assert.equal((await settled(id)).status, "cancelled");

  const cancelled = await searchStatus();
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.result, null);
  assert.deepEqual(cancelled.progressDetail, {
    lanes: [
      { source: "hitomi", state: "done", artistsDone: 2, artistsTotal: 2 },
      {
        source: "nhentai",
        state: "searching",
        artistsDone: 0,
        artistsTotal: 2,
      },
      EHENTAI_SKIPPED,
    ],
    newFinds: 2,
  });
});

test("a failed search's Task keeps the progress it reached and its count of new finds", async () => {
  copiesByArtists(4);
  answers.nhentai = failingFor("nhentai");
  // Not a failed query: this stand-in cannot be searched at all.
  doujinProviders.hitomi = {
    ...doujinProviders.hitomi,
    get searchPage(): never {
      throw new Error("This stand-in is broken");
    },
  };

  const failed = await settled(await startedTaskId());

  assert.equal(failed.status, "failed");
  assert.equal(failed.errorMessage, "This stand-in is broken");
  // nHentai stored what its three queries found before the fault stopped it.
  assert.deepEqual((await searchStatus()).progressDetail, {
    lanes: [
      { source: "hitomi", state: "searching", artistsDone: 0, artistsTotal: 4 },
      {
        source: "nhentai",
        state: "searching",
        artistsDone: 3,
        artistsTotal: 4,
      },
      EHENTAI_SKIPPED,
    ],
    newFinds: 3,
  });
});

test("a search that could not start has no progress on its Task", async () => {
  copiesByArtists(1);
  globalThis.fetch = async () => new Response("down", { status: 500 });

  const failed = await settled(await startedTaskId());

  assert.equal(failed.status, "failed");
  assert.equal("progressDetail" in (await searchStatus()), false);
});

test("a Doujin Provider's progress reads as artists done out of artists to search, and a skipped one never as zero progress", () => {
  const lane = { source: "nhentai", artistsDone: 3, artistsTotal: 12 } as const;
  assert.equal(
    describeLaneProgress({ ...lane, state: "searching" }),
    "3 of 12 artists"
  );
  assert.equal(
    describeLaneProgress({
      ...lane,
      state: "searching",
      artistsDone: 0,
      artistsTotal: 1,
    }),
    "0 of 1 artist"
  );
  assert.equal(
    describeLaneProgress({ ...lane, state: "done", artistsDone: 12 }),
    "12 of 12 artists, done"
  );
  assert.equal(
    describeLaneProgress({
      ...lane,
      state: "stopped",
      reason: "3 queries in a row failed",
    }),
    "Stopped at 3 of 12 artists: 3 queries in a row failed"
  );
  assert.equal(
    describeLaneProgress({
      source: "ehentai",
      state: "skipped",
      artistsDone: 0,
      artistsTotal: 0,
      reason: "no account is saved",
    }),
    "Skipped: no account is saved"
  );
});

test("a Task's kept progress is read only when it is a Better Edition Search's", () => {
  const progress = {
    lanes: [
      { source: "hitomi", state: "done", artistsDone: 2, artistsTotal: 2 },
      {
        source: "nhentai",
        state: "skipped",
        artistsDone: 0,
        artistsTotal: 0,
        reason: "every artist was searched in the last 30 days",
      },
      {
        source: "ehentai",
        state: "searching",
        artistsDone: 1,
        artistsTotal: 5,
      },
    ],
    newFinds: 1,
  };
  assert.deepEqual(readBetterEditionSearchProgress(progress), progress);
  assert.deepEqual(totalBetterEditionProgress(progress as never), {
    current: 3,
    total: 7,
  });
  assert.equal(readBetterEditionSearchProgress(undefined), null);
  assert.equal(readBetterEditionSearchProgress({ lanes: [] }), null);
  assert.equal(
    readBetterEditionSearchProgress({
      ...progress,
      lanes: [{ ...progress.lanes[0], state: "resting" }],
    }),
    null
  );
});
