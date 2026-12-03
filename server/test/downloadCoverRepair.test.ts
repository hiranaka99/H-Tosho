import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { coverImage } from "./fixtures/coverImage.js";
import { readJson } from "./helpers/json.js";

// DATA_DIR is read when the db module loads, so set it before importing.
const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-download-cover-repair-")
);
const output = path.join(dataDir, "downloads");
process.env.HTOSHO_DATA_DIR = dataDir;
process.env.HTOSHO_COVER_HISTORY_LIMIT_MIB = "256";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { buildZip } = await import("../src/downloader/zip.js");
const {
  DEFAULT_DOWNLOADER,
  setDownloaderSettings,
  setKavitaConnection,
  setLibraryOverride,
  setProviderSetting,
} = await import("../src/services/settings.js");
const { queueDownloadedMatchDiscovery } =
  await import("../src/services/downloadDiscovery.js");
const { coverRepairTiming } =
  await import("../src/services/coverRepairWithinLock.js");
const { runJob } = await import("../src/jobs/executor.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { getProvider } = await import("../src/providers/registry.js");
const { api } = await import("../src/routes/api.js");
initDb();
Object.assign(coverRepairTiming, { pollMs: 1_000, timeoutMs: 3_000 });

const provider = getProvider("anilist")!;
const originalSearch = provider.search,
  originalFetch = globalThis.fetch;
// Keep a real event-loop turn available while Date and setTimeout are mocked.
const realSetTimeout = globalThis.setTimeout;
const yieldToIo = () =>
  new Promise<void>((resolve) => realSetTimeout(resolve, 5));

const firstPage = coverImage(200, 30, 30, 4, 6);
const EMPTY_METADATA = {
  id: 1,
  summary: "",
  genres: [],
  tags: [],
  writers: [],
  coverArtists: [],
  publishers: [],
  characters: [],
  pencillers: [],
  inkers: [],
  imprints: [],
  colorists: [],
  letterers: [],
  editors: [],
  translators: [],
  teams: [],
  locations: [],
  ageRating: 0,
  releaseYear: 0,
  language: "",
  maxCount: 0,
  totalCount: 0,
  publicationStatus: 0,
  webLinks: "",
};

let nextSeriesId = 500;

interface FakeKavita {
  seriesId: number;
  name: string;
  downloadPath: string;
  requests: { method: string; url: string }[];
  cover: { token: string | null; image: Buffer | null; locked: boolean };
}

/**
 * Kavita importing one finished download into a series of its own. `cover`
 * is the series cover Kavita reports once its scan has settled; a forced
 * metadata refresh regenerates nothing, so a repair falls back to the first page.
 */
function fakeKavita(options: {
  name: string;
  cover?: FakeKavita["cover"];
  folderPath?: string;
}): FakeKavita {
  const seriesId = nextSeriesId++;
  const folder = path.join(output, options.name);
  const downloadPath = path.join(folder, `${options.name}.cbz`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    downloadPath,
    buildZip([{ name: "001.png", data: firstPage }])
  );
  const kavita: FakeKavita = {
    seriesId,
    name: options.name,
    downloadPath,
    requests: [],
    cover: options.cover ?? { token: null, image: null, locked: false },
  };
  let statusReads = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    kavita.requests.push({ method, url });
    const series = {
      id: seriesId,
      libraryId: 1,
      name: options.name,
      sortName: options.name,
      folderPath: options.folderPath ?? folder,
      coverImage: kavita.cover.token,
      coverImageLocked: kavita.cover.locked,
    };
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        { id: 1, name: "Downloads", type: 0, folders: [output] },
      ]);
    if (url.endsWith("/api/Library/scan-folder")) return Response.json({});
    // Kavita reports its import scan once, then settles.
    if (url.includes("/api/Server/is-task-running"))
      return Response.json(++statusReads <= 6);
    if (url.includes("/api/Server/server-info-slim"))
      return Response.json({ kavitaVersion: "0.9.1", installId: "install" });
    if (url.includes("/api/Series/all-v2")) return Response.json([series]);
    if (url.endsWith(`/api/Series/${seriesId}`)) return Response.json(series);
    if (url.includes("/api/Search/chapters-by-series?"))
      return Response.json([{ files: [{ filePath: downloadPath }] }]);
    if (url.includes("/api/Series/metadata?"))
      return Response.json({ ...EMPTY_METADATA, seriesId });
    if (url.includes("/api/Image/series-cover"))
      return kavita.cover.image
        ? new Response(kavita.cover.image, {
            headers: { "content-type": "image/png" },
          })
        : Response.json("no-cover-image", { status: 400 });
    if (url.endsWith("/api/Series/refresh-metadata") && method === "POST")
      return new Response(null, { status: 200 });
    if (url.endsWith("/api/Upload/series") && method === "POST") {
      const upload = JSON.parse(String(init?.body)) as {
        url: string;
        lockCover: boolean;
      };
      kavita.cover = {
        token: `upload${seriesId}.png`,
        image: Buffer.from(upload.url, "base64"),
        locked: upload.lockCover,
      };
      return Response.json("");
    }
    throw new Error(`Unexpected Kavita request: ${method} ${url}`);
  }) as typeof fetch;
  return kavita;
}

beforeEach(() => {
  setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "test" });
  const db = getDb();
  for (const table of [
    schema.jobLogs,
    schema.jobs,
    schema.matchSuggestions,
    schema.seriesMatches,
  ])
    db.delete(table).run();
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: output,
    requestDelayMs: 0,
  });
  setLibraryOverride({ libraryId: 1, priority: ["anilist"], autoMatch: false });
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });
  provider.search = async () => [];
});
afterEach(() => {
  provider.search = originalSearch;
  globalThis.fetch = originalFetch;
});

type LogEntry = { level: string; message: string };

/** Run the follow-up job a finished download queues, on a simulated clock. */
async function runDownloadFollowUp(t: TestContext, kavita: FakeKavita) {
  const id = queueDownloadedMatchDiscovery(kavita.downloadPath, kavita.name)!;
  const logs: LogEntry[] = [];
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let done = false;
  const result = runJob(jobQueue.get(id)!, (level, message) => {
    logs.push({ level, message });
  }).finally(() => {
    done = true;
  });
  void result.catch(() => {});
  for (let step = 0; step < 300; step++) {
    await yieldToIo();
    if (done) return { result: await result, logs };
    t.mock.timers.tick(1_000);
  }
  return assert.fail("The download follow-up did not settle");
}

async function history(seriesId: number) {
  const list: { items: { id: string; origin: string }[] } = await readJson(
    await api.request(`/series/${seriesId}/metadata-history`)
  );
  return list.items;
}

const writes = (kavita: FakeKavita) =>
  kavita.requests
    .filter(
      (request) =>
        request.method === "POST" &&
        /refresh-metadata|Upload\/series/.test(request.url)
    )
    .map((request) => new URL(request.url).pathname);

test("a download that lands in a coverless series ends with that series repaired", async (t) => {
  const kavita = fakeKavita({ name: "Coverless download" });

  const { result } = await runDownloadFollowUp(t, kavita);

  assert.equal(result.processed, 1);
  assert.deepEqual(writes(kavita), [
    "/api/Series/refresh-metadata",
    "/api/Upload/series",
  ]);
  assert.deepEqual(kavita.cover, {
    token: `upload${kavita.seriesId}.png`,
    image: firstPage,
    locked: false,
  });
  const entries = await history(kavita.seriesId);
  assert.deepEqual(
    entries.map((entry) => entry.origin),
    ["cover-first-page"]
  );
});

test("a download into a series that already has a cover leaves it alone and records nothing", async (t) => {
  const existing = coverImage(30, 30, 200);
  const kavita = fakeKavita({
    name: "Covered download",
    cover: { token: "existing.png", image: existing, locked: true },
  });

  const { result } = await runDownloadFollowUp(t, kavita);

  assert.equal(result.processed, 1);
  assert.deepEqual(writes(kavita), []);
  assert.ok(
    !kavita.requests.some((request) =>
      request.url.endsWith(`/api/Series/${kavita.seriesId}`)
    ),
    "The settled listing already says the series has a cover"
  );
  assert.deepEqual(await history(kavita.seriesId), []);
});

test("a download into a series with a protected cover is skipped", async (t) => {
  const kavita = fakeKavita({ name: "Protected download" });
  const locked = await api.request(`/series/${kavita.seriesId}/field-locks`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lockedFields: ["cover"], expectedRevision: 0 }),
  });
  assert.equal(locked.status, 200);

  const { result } = await runDownloadFollowUp(t, kavita);

  assert.equal(result.processed, 1);
  assert.deepEqual(writes(kavita), []);
  assert.equal(kavita.cover.token, null);
  assert.deepEqual(await history(kavita.seriesId), []);
});

test("the download follow-up succeeds with a repair warning when the series folder can only be guessed", async (t) => {
  const kavita = fakeKavita({
    name: "Guessed download",
    folderPath: "/kavita/Doujins/Guessed download",
  });

  const { result, logs } = await runDownloadFollowUp(t, kavita);

  assert.equal(result.processed, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(writes(kavita), ["/api/Series/refresh-metadata"]);
  assert.equal(kavita.cover.token, null);
  const warning = logs.find(
    (entry) => entry.level === "warn" && /cover/.test(entry.message)
  );
  assert.ok(warning, `No repair warning in ${JSON.stringify(logs)}`);
  assert.match(warning.message, /Guessed download/);
  assert.match(warning.message, /add a Library Path Mapping in Settings/);
  assert.deepEqual(await history(kavita.seriesId), []);
});
