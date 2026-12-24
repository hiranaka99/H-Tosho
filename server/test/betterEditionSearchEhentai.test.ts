/**
 * A Better Edition Search's E-Hentai lane, observed through the module's own
 * functions, the Task route and the finds route, with stand-in Doujin
 * Providers (no network). The stand-in E-Hentai provider starts each query
 * through the shared request gate, as the real adapter does.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { BetterEditionLaneProgress } from "../src/contracts/betterEditionSearchProgress.js";
import type { DoujinSource } from "../src/contracts/doujin.js";
import type {
  DoujinProvider,
  DoujinSearchResult,
} from "../src/downloader/types.js";
import { scannedChapters } from "./helpers/kavita.js";
import { settledTask, until } from "./helpers/waiting.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-ehentai-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { libraryScope, listBetterEditionFinds, runBetterEditionSearch } =
  await import("../src/services/betterEditionSearch.js");
const { describeBetterEditionSearch, readBetterEditionSearchSummary } =
  await import("../src/contracts/betterEditionSearch.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const {
  setDownloaderSettings,
  setKavitaConnection,
  DEFAULT_DOWNLOADER,
  setDoujinFeatures,
} = await import("../src/services/settings.js");
const { saveEhentaiAccount, removeEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { EhentaiUpstreamError } =
  await import("../src/downloader/ehentaiClient.js");
const { getEhentaiGate, resetEhentaiGate } =
  await import("../src/downloader/ehentaiGate.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { downloadQueue } = await import("../src/downloader/engine.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { runJob } = await import("../src/jobs/executor.js");
const { api } = await import("../src/routes/api.js");
const { needsAttention } = await import("../src/contracts/jobAttention.js");
initDb();
jobQueue.registerHandler(runJob);

const SERIES_ID = 42;
const LIBRARY_ID = 1;
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
let libraryRoot = "";
let seriesDir = "";
/** The queries each stand-in Doujin Provider received, in order. */
let received: Record<DoujinSource, string[]>;
/** What each stand-in answers a query with; a thrown error is a failed query. */
let answers: Partial<
  Record<DoujinSource, (query: string) => DoujinSearchResult[]>
>;
/** What the stand-in E-Hentai provider was asked to resolve for a download. */
let resolved: string[];

/** Fast pacing, so no test waits out E-Hentai's real limit. */
const FAST = { minGapMs: 1, maxConcurrent: 4 };
const fastGate = () => resetEhentaiGate({ html: FAST, api: FAST, image: FAST });

function saveAccount(site: "e-hentai" | "exhentai" = "e-hentai"): void {
  saveEhentaiAccount({
    site,
    session: {
      ipb_member_id: "12345",
      ipb_pass_hash: "abcdef",
      ...(site === "exhentai" ? { igneous: "fixture" } : {}),
    },
    expectedRevision: getAccountRevision(),
  });
}

/** A real archive with ComicInfo metadata in the searched series. */
function archive(
  name: string,
  fields: { title: string; artist: string; language?: string }
): string {
  const file = path.join(seriesDir, name);
  const xml = `<Title>${fields.title}</Title><Artist>${fields.artist}</Artist><LanguageISO>${fields.language ?? "en"}</LanguageISO>`;
  fs.writeFileSync(
    file,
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
  return file;
}

/** One censored-or-unmarked copy each by Artist A, Artist B, … */
function copiesByArtists(count: number): void {
  for (const letter of "ABCDEF".slice(0, count))
    archive(`${letter}.cbz`, {
      title: `Work ${letter}`,
      artist: `Artist ${letter}`,
    });
}

/** The fixture artist a query names; Hitomi writes "artist_a". */
const artistIn = (query: string) =>
  /artist[ _]([a-f])/i.exec(query)?.[1].toUpperCase() ?? "?";

/** The uncensored edition of the queried artist's work, as each stand-in returns it. */
function uncensoredEdition(
  source: DoujinSource,
  query: string
): DoujinSearchResult {
  const letter = artistIn(query);
  return {
    source,
    galleryId: `${source}-${letter}`,
    title: `Work ${letter} [Uncensored]`,
    artists: [`Artist ${letter}`],
    language: "english",
    pageCount: 20,
    tags: [],
    url: `https://${source}.example/g/${letter}`,
  };
}

const ehentaiQuery = (artist: string, language = "english") =>
  `artist:"${artist}$" ~uncensored ~decensored language:"${language}$"`;

const startTask = (command: Record<string, unknown>) =>
  api.request("/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "find-better-editions", ...command }),
  });

async function startedTaskId(
  command: Record<string, unknown> = { seriesId: SERIES_ID }
): Promise<number> {
  const response = await startTask(command);
  assert.equal(response.status, 202, await response.clone().text());
  const body: unknown = await response.json();
  assert.ok(body && typeof body === "object" && "id" in body);
  assert.equal(typeof body.id, "number");
  return body.id as number;
}

const settled = (id: number) =>
  settledTask(() => jobQueue.get(id), `Task ${id}`);

const logged = (taskId: number, level: string) =>
  jobQueue
    .logs(taskId)
    .filter((line) => line.level === level)
    .map((line) => line.message);

const downloadStatus = (id: number) => downloadQueue.get(id)?.status ?? "";

const found = async () =>
  (await listBetterEditionFinds()).map((find) => find.galleryId).toSorted();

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
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  fastGate();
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
        { id: LIBRARY_ID, name: "Doujinshi", type: 0, folders: [libraryRoot] },
      ]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json(scannedChapters(seriesDir));
    if (url.endsWith(`/api/Series/${SERIES_ID}`))
      return Response.json({
        id: SERIES_ID,
        libraryId: LIBRARY_ID,
        name: "Sample Series",
        folderPath: seriesDir,
      });
    throw new Error(`Unexpected network request: ${url}`);
  };
  received = { hitomi: [], nhentai: [], ehentai: [] };
  answers = {};
  resolved = [];
  for (const source of ["hitomi", "nhentai", "ehentai"] as const)
    doujinProviders[source] = {
      ...originalProviders[source],
      // No images to compare: these tests are about the queries.
      getSmallPages: undefined,
      // One artist at a time, unless a test turns joint searches on.
      uncensoredArtistsQueries: undefined,
      async getGallery(idOrUrl) {
        if (source !== "ehentai")
          throw new Error("A Better Edition Search fetches no gallery page");
        resolved.push(idOrUrl);
        return {
          ...uncensoredEdition("ehentai", "Artist A"),
          galleryId: "700001-abcdef0123",
          pages: [],
        };
      },
      async search() {
        throw new Error("A Better Edition Search uses the paged search");
      },
      async searchPage(query, offset, limit, _sort, opts) {
        received[source].push(query);
        // E-Hentai's adapter starts every request through the shared gate.
        if (source === "ehentai")
          (await getEhentaiGate().html.acquire(opts?.signal))();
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
  resetEhentaiGate();
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("with an account saved, E-Hentai is sent one query per artist and language, and its finds are stored", async () => {
  saveAccount();
  archive("one.cbz", { title: "Work A", artist: "Artist A" });
  archive("two.cbz", { title: "Another Work", artist: "Artist A" });
  archive("three.cbz", {
    title: "A Third Work",
    artist: "Artist A",
    language: "ja",
  });
  answers.ehentai = (query) =>
    query.includes("english") ? [uncensoredEdition("ehentai", query)] : [];

  const task = await settled(await startedTaskId());

  assert.equal(task.status, "completed", task.errorMessage ?? "");
  assert.deepEqual(received.ehentai, [
    ehentaiQuery("Artist A"),
    ehentaiQuery("Artist A", "japanese"),
  ]);
  assert.deepEqual(task.result, {
    providers: [
      { source: "hitomi", artistsSearched: 1, limitReached: [] },
      { source: "nhentai", artistsSearched: 1, limitReached: [] },
      { source: "ehentai", artistsSearched: 1, limitReached: [] },
    ],
    newFinds: 1,
    missingMetadata: 0,
  });
  assert.equal(needsAttention(task), false);
  assert.deepEqual(
    (await listBetterEditionFinds()).map(
      ({ source, galleryId, url, ownedCopies }) => ({
        source,
        galleryId,
        url,
        improvesOn: ownedCopies.map((copy) => copy.title),
      })
    ),
    [
      {
        source: "ehentai",
        galleryId: "ehentai-A",
        url: "https://ehentai.example/g/A",
        improvesOn: ["Work A"],
      },
    ]
  );
});

test("with no account saved, E-Hentai is sent no query, and the summary says it was skipped without a warning", async () => {
  copiesByArtists(2);
  answers.hitomi = (query) => [uncensoredEdition("hitomi", query)];

  const taskId = await startedTaskId();
  const task = await settled(taskId);

  assert.equal(task.status, "completed", task.errorMessage ?? "");
  assert.deepEqual(received.ehentai, []);
  assert.equal(received.hitomi.length, 2);
  assert.equal(received.nhentai.length, 2);
  assert.deepEqual(task.result, {
    providers: [
      { source: "hitomi", artistsSearched: 2, limitReached: [] },
      { source: "nhentai", artistsSearched: 2, limitReached: [] },
    ],
    skipped: [{ source: "ehentai", reason: "no E-Hentai account is saved" }],
    newFinds: 2,
    missingMetadata: 0,
  });
  assert.equal(needsAttention(task), false);
  assert.deepEqual(logged(taskId, "warn"), []);
  assert.ok(
    logged(taskId, "info").includes(
      "E-Hentai was skipped: no E-Hentai account is saved"
    )
  );
  const summary = readBetterEditionSearchSummary(task.result);
  assert.ok(summary);
  assert.deepEqual(describeBetterEditionSearch(summary), [
    "Hitomi.la: 2 artists searched",
    "nHentai: 2 artists searched",
    "E-Hentai was skipped: no E-Hentai account is saved",
    "2 new finds",
  ]);
});

test("an exhausted quota stops E-Hentai at once with a warning, while Hitomi and nHentai search every artist", async () => {
  saveAccount();
  copiesByArtists(4);
  for (const source of ["hitomi", "nhentai"] as const)
    answers[source] = (query) => [uncensoredEdition(source, query)];
  answers.ehentai = (query) => {
    if (artistIn(query) === "B")
      throw new EhentaiUpstreamError(
        "The E-Hentai quota is exhausted for this account.",
        "quota",
        509
      );
    return [uncensoredEdition("ehentai", query)];
  };

  const taskId = await startedTaskId();
  const task = await settled(taskId);

  assert.equal(task.status, "completed", task.errorMessage ?? "");
  assert.deepEqual(received.ehentai, [
    ehentaiQuery("Artist A"),
    ehentaiQuery("Artist B"),
  ]);
  assert.equal(received.hitomi.length, 4);
  assert.equal(received.nhentai.length, 4);
  assert.deepEqual(task.result, {
    providers: [
      { source: "hitomi", artistsSearched: 4, limitReached: [] },
      { source: "nhentai", artistsSearched: 4, limitReached: [] },
      {
        source: "ehentai",
        artistsSearched: 1,
        limitReached: [],
        failed: 1,
        stopped: {
          reason: "its quota for this account is exhausted",
          artistsLeft: 3,
        },
      },
    ],
    newFinds: 9,
    missingMetadata: 0,
  });
  assert.equal(needsAttention(task), true);
  assert.deepEqual(logged(taskId, "warn"), [
    "E-Hentai: the search for Artist B (english) failed: The E-Hentai quota is exhausted for this account.",
    "E-Hentai stopped: its quota for this account is exhausted; 3 artists left for the next search",
  ]);
});

const run = () =>
  runBetterEditionSearch({
    scope: libraryScope([LIBRARY_ID]),
    log: () => {},
  });

/** A fresh search in which E-Hentai fails Artist A's query in the given way: the queries it then received, and whether it stopped. */
async function searchFailing(
  kind: "banned" | "rate-limited" | "denied" | "unavailable"
) {
  getDb().delete(schema.betterEditionSearched).run();
  received.ehentai = [];
  answers.ehentai = (query) => {
    if (artistIn(query) === "A")
      throw new EhentaiUpstreamError("E-Hentai said no.", kind);
    return [];
  };
  const summary = await run();
  return {
    queries: received.ehentai.length,
    stopped: summary.providers[2].stopped,
  };
}

test("a ban, too many requests and a refused account each stop E-Hentai at once, and an outage does not", async () => {
  saveAccount();
  copiesByArtists(3);

  assert.deepEqual(await searchFailing("banned"), {
    queries: 1,
    stopped: {
      reason: "it has temporarily banned this IP address",
      artistsLeft: 3,
    },
  });
  assert.deepEqual(await searchFailing("rate-limited"), {
    queries: 1,
    stopped: { reason: "it reported too many requests", artistsLeft: 3 },
  });
  assert.deepEqual(await searchFailing("denied"), {
    queries: 1,
    stopped: { reason: "it refused the saved account", artistsLeft: 3 },
  });
  assert.deepEqual(await searchFailing("unavailable"), {
    queries: 3,
    stopped: undefined,
  });
});

test("the progress shows E-Hentai as skipped while no account is saved, and as stopped with the reason when it is refused", async () => {
  copiesByArtists(2);
  let lanes: BetterEditionLaneProgress[] = [];
  const search = () =>
    runBetterEditionSearch({
      scope: libraryScope([LIBRARY_ID]),
      searchEverythingAgain: true,
      log: () => {},
      onProgress: (progress) => {
        lanes = progress.lanes;
      },
    });

  await search();

  assert.deepEqual(lanes.at(-1), {
    source: "ehentai",
    state: "skipped",
    artistsDone: 0,
    artistsTotal: 0,
    reason: "no E-Hentai account is saved",
  });

  saveAccount();
  answers.ehentai = () => {
    throw new EhentaiUpstreamError("Quota exhausted.", "quota", 509);
  };
  await search();

  assert.deepEqual(
    lanes.map((lane) => lane.state),
    ["done", "done", "stopped"]
  );
  assert.deepEqual(lanes.at(-1), {
    source: "ehentai",
    state: "stopped",
    artistsDone: 1,
    artistsTotal: 2,
    reason: "its quota for this account is exhausted",
  });
});

test("the search after E-Hentai stopped queries the artists it left, and only those", async () => {
  saveAccount();
  copiesByArtists(3);
  answers.ehentai = (query) => {
    if (artistIn(query) === "B")
      throw new EhentaiUpstreamError("Quota exhausted.", "quota", 509);
    return [uncensoredEdition("ehentai", query)];
  };
  const first = await run();
  assert.equal(first.providers[2].stopped?.artistsLeft, 2);
  assert.deepEqual(await found(), ["ehentai-A"]);
  received = { hitomi: [], nhentai: [], ehentai: [] };
  answers.ehentai = (query) => [uncensoredEdition("ehentai", query)];

  const second = await run();

  assert.deepEqual(received, {
    hitomi: [],
    nhentai: [],
    ehentai: [ehentaiQuery("Artist B"), ehentaiQuery("Artist C")],
  });
  assert.deepEqual(second.providers[2], {
    source: "ehentai",
    artistsSearched: 2,
    artistsRecentlySearched: 1,
    limitReached: [],
  });
  assert.deepEqual(await found(), ["ehentai-A", "ehentai-B", "ehentai-C"]);
});

/** Let E-Hentai be asked for several artists at once, as its adapter allows. */
function searchJointly(): void {
  doujinProviders.ehentai = {
    ...doujinProviders.ehentai,
    uncensoredArtistsQueries:
      originalProviders.ehentai.uncensoredArtistsQueries,
  };
}
const jointQueries = (...letters: string[]) => {
  const either = letters.length > 1 ? "~" : "";
  const artists = letters.map((letter) => `${either}a:"Artist ${letter}$"`);
  return [
    `uncensored l:"english$" ${artists.join(" ")}`,
    `decensored -o:uncensored$ l:"english$" ${artists.join(" ")}`,
  ];
};
/** The Better Editions of every artist a joint query names. */
const editionsOfAll = (query: string) =>
  [...query.matchAll(/Artist [A-F]/g)].map(([artist]) =>
    uncensoredEdition("ehentai", artist)
  );

test("one E-Hentai search covers several artists, and each artist gets its own finds and is remembered", async () => {
  saveAccount();
  copiesByArtists(3);
  searchJointly();
  // The first query finds what is tagged, the second what only a title marks.
  answers.ehentai = (query) =>
    editionsOfAll(query).filter(
      ({ galleryId }) =>
        (galleryId === "ehentai-B") === query.startsWith("decensored")
    );

  const summary = await run();

  assert.deepEqual(received.ehentai, jointQueries("A", "B", "C"));
  assert.deepEqual(await found(), ["ehentai-A", "ehentai-B", "ehentai-C"]);
  assert.deepEqual(summary.providers[2], {
    source: "ehentai",
    artistsSearched: 3,
    limitReached: [],
  });
  received.ehentai = [];
  await run();
  assert.deepEqual(received.ehentai, [], "every artist is remembered");
});

test("copies in several languages are searched jointly by language", async () => {
  saveAccount();
  copiesByArtists(2);
  for (const letter of ["A", "B"])
    archive(`${letter}-ja.cbz`, {
      title: `Other ${letter}`,
      artist: `Artist ${letter}`,
      language: "ja",
    });
  searchJointly();

  const summary = await run();

  assert.deepEqual(received.ehentai, [
    ...jointQueries("A", "B"),
    ...jointQueries("A", "B").map((query) =>
      query.replace("english", "japanese")
    ),
  ]);
  assert.equal(summary.providers[2].artistsSearched, 2);
});

test("when a joint E-Hentai search fails, each artist is asked about alone, so only the failing one is left out", async () => {
  saveAccount();
  copiesByArtists(3);
  searchJointly();
  answers.ehentai = (query) => {
    if (query.includes("Artist B"))
      throw new EhentaiUpstreamError("No answer.", "unavailable");
    return editionsOfAll(query);
  };

  const summary = await run();

  assert.deepEqual(received.ehentai, [
    jointQueries("A", "B", "C")[0],
    ...jointQueries("A"),
    jointQueries("B")[0],
    ...jointQueries("C"),
  ]);
  assert.deepEqual(await found(), ["ehentai-A", "ehentai-C"]);
  assert.deepEqual(summary.providers[2], {
    source: "ehentai",
    artistsSearched: 2,
    limitReached: [],
    failed: 1,
  });
});

test("an outage during joint E-Hentai searches stops the lane after three artists", async () => {
  saveAccount();
  copiesByArtists(6);
  searchJointly();
  answers.ehentai = () => {
    throw new EhentaiUpstreamError("No answer.", "unavailable");
  };

  const summary = await run();

  assert.deepEqual(received.ehentai, [
    jointQueries("A", "B", "C", "D", "E", "F")[0],
    jointQueries("A")[0],
    jointQueries("B")[0],
    jointQueries("C")[0],
  ]);
  assert.deepEqual(summary.providers[2].stopped, {
    reason: "3 queries in a row failed",
    artistsLeft: 6,
  });
});

test("a joint E-Hentai search that finds too much is sent again artist by artist, each up to its own limit", async () => {
  saveAccount();
  copiesByArtists(2);
  searchJointly();
  answers.ehentai = (query) =>
    query.startsWith("decensored")
      ? []
      : editionsOfAll(query).flatMap((edition) =>
          Array.from(
            { length: edition.galleryId === "ehentai-A" ? 201 : 1 },
            (_, index) => ({
              ...edition,
              galleryId: `${edition.galleryId}-${index}`,
            })
          )
        );

  const summary = await run();

  assert.deepEqual(received.ehentai, [
    jointQueries("A", "B")[0],
    ...jointQueries("A"),
    ...jointQueries("B"),
  ]);
  assert.deepEqual(summary.providers[2], {
    source: "ehentai",
    artistsSearched: 2,
    limitReached: ["Artist A"],
  });
});

test("a refusal of a joint E-Hentai search that lasts stops the lane without another request", async () => {
  saveAccount();
  copiesByArtists(3);
  searchJointly();
  answers.ehentai = () => {
    throw new EhentaiUpstreamError("Quota exhausted.", "quota", 509);
  };

  const summary = await run();

  assert.equal(received.ehentai.length, 1);
  assert.deepEqual(summary.providers[2].stopped, {
    reason: "its quota for this account is exhausted",
    artistsLeft: 3,
  });
});

test("cancelling while an E-Hentai query waits on the request gate stops the Task promptly, after Hitomi and nHentai finished", async () => {
  saveAccount();
  copiesByArtists(2);
  answers.hitomi = (query) => [uncensoredEdition("hitomi", query)];
  // One E-Hentai request a minute: the second artist's query waits its turn.
  resetEhentaiGate({
    html: { minGapMs: 60_000, maxConcurrent: 1 },
    api: FAST,
    image: FAST,
  });

  const taskId = await startedTaskId();
  await until(
    async () =>
      received.ehentai.length === 2 &&
      received.hitomi.length === 2 &&
      received.nhentai.length === 2 &&
      (await found()).length === 2,
    "Hitomi and nHentai to finish while E-Hentai waits"
  );
  assert.equal(jobQueue.get(taskId)?.status, "running");
  const cancelledAt = Date.now();
  const cancelled = await api.request(`/jobs/${taskId}/cancel`, {
    method: "POST",
  });
  assert.equal(cancelled.status, 200);
  const task = await settled(taskId);

  assert.equal(task.status, "cancelled", task.errorMessage ?? "");
  assert.ok(Date.now() - cancelledAt < 2000, "the Task did not wait its turn");
  assert.deepEqual(logged(taskId, "warn"), []);
  assert.deepEqual(await found(), ["hitomi-A", "hitomi-B"]);
});

test("an ExHentai find is listed with its own link and a cover from the cover proxy, and its download resolves that link after the account switches to E-Hentai", async (t) => {
  saveAccount("exhentai");
  archive("one.cbz", { title: "Work A", artist: "Artist A" });
  const link = "https://exhentai.org/g/700001/abcdef0123/";
  answers.ehentai = (query) => [
    {
      ...uncensoredEdition("ehentai", query),
      site: "exhentai",
      galleryId: "700001-abcdef0123",
      coverUrl: "https://s.exhentai.org/t/ab/cd/abcd-250.jpg",
      url: link,
    },
  ];
  await run();

  const listed = await api.request("/doujin/better-editions");
  assert.equal(listed.status, 200);
  const page = (await listed.json()) as {
    items: { source: string; url: string; coverUrl: string }[];
  };
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].source, "ehentai");
  assert.equal(page.items[0].url, link);
  assert.match(page.items[0].coverUrl, /^\/media\?u=/);

  saveAccount("e-hentai");
  const preflight = t.mock.method(
    doujinProviders.ehentai as Required<
      Pick<DoujinProvider, "getGalleryMetadata">
    >,
    "getGalleryMetadata",
    async () => ({
      ...uncensoredEdition("ehentai", "Artist A"),
      galleryId: "700001-abcdef0123",
      pageCount: 2,
    })
  );
  const download = await api.request("/downloads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source: "ehentai",
      galleryId: "700001-abcdef0123",
      title: "Work A [Uncensored]",
      url: page.items[0].url,
      allowDuplicate: true,
    }),
  });

  assert.equal(download.status, 202, await download.clone().text());
  const { id } = (await download.json()) as { id: number };
  await until(
    () => !["queued", "downloading"].includes(downloadStatus(id)),
    "the download to settle"
  );
  // Neither the duplicate check nor the download asked for the bare gallery
  // ID, which would resolve on the site the account selects now.
  assert.deepEqual(
    preflight.mock.calls.map(({ arguments: args }) => args),
    [[link]]
  );
  assert.deepEqual(resolved, [link]);
});
