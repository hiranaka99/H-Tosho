import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { coverImage } from "./fixtures/coverImage.js";
import { readJson } from "./helpers/json.js";

// DATA_DIR is read when the db module loads, so set it before importing.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-cover-repair-"));
process.env.HTOSHO_DATA_DIR = dataDir;
process.env.HTOSHO_COVER_HISTORY_LIMIT_MIB = "256";

const { initDb } = await import("../src/db/index.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { setKavitaConnection, setDownloaderSettings, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { repairSeriesCover } = await import("../src/services/coverRepair.js");
const { coverRepairTiming } =
  await import("../src/services/coverRepairWithinLock.js");
const { KavitaClient } = await import("../src/kavita/client.js");
const { api } = await import("../src/routes/api.js");

initDb();
setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
Object.assign(coverRepairTiming, { pollMs: 5, settleMs: 10, timeoutMs: 60 });

const realFetch = globalThis.fetch;
beforeEach(() => {
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: dataDir });
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const regenerated = coverImage(20, 200, 40);
const firstPage = coverImage(200, 30, 30, 4, 6);
const secondPage = coverImage(30, 30, 200);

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

let nextSeriesId = 300;

/** A real series folder of CBZ chapters under the shared download directory. */
function seriesFolder(name: string): string {
  const dir = path.join(dataDir, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, "Chapter 1.cbz"),
    buildZip([
      { name: "001.png", data: firstPage },
      { name: "002.png", data: secondPage },
    ])
  );
  fs.writeFileSync(
    path.join(dir, "Chapter 2.cbz"),
    buildZip([{ name: "001.png", data: secondPage }])
  );
  return dir;
}

interface FakeKavita {
  seriesId: number;
  requests: { method: string; url: string; body: unknown }[];
  cover: { token: string | null; image: Buffer | null; locked: boolean };
  /** Pending: Kavita's cover task is queued or running for this many more status reads. */
  coverTaskReads: number;
}

/**
 * Kavita for one coverless series. `regenerates` is what Kavita's forced
 * metadata refresh produces: a generated cover, or still nothing. With
 * `refreshReads`, the refresh runs as a background cover task that Kavita
 * reports running for that many status reads, and its cover (if any) appears
 * only when the task finishes.
 */
function fakeKavita(options: {
  folderPath: string;
  /** The files Kavita records for the series; by default all in its folder. */
  files?: string[];
  regenerates: boolean;
  refreshReads?: number;
  /**
   * Kavita before 0.9.1: the method-scoped task status calls are rejected and
   * the bare call only knows scan tasks, so it reports idle. The refresh's
   * cover (if any) appears after this many further series reads.
   */
  legacyTaskStatus?: { coverAfterSeriesReads: number };
  cover?: FakeKavita["cover"];
}): FakeKavita {
  const seriesId = nextSeriesId++;
  const kavita: FakeKavita = {
    seriesId,
    requests: [],
    cover: options.cover ?? { token: null, image: null, locked: false },
    coverTaskReads: 0,
  };
  let legacyReadsLeft: number | null = null;
  const regenerate = () => {
    if (options.regenerates)
      kavita.cover = {
        token: `v${seriesId}.png`,
        image: regenerated,
        locked: false,
      };
  };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body: unknown =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    kavita.requests.push({ method, url, body });
    if (url.includes("/api/Server/server-info-slim"))
      return Response.json({ kavitaVersion: "0.9.1", installId: "install" });
    if (options.legacyTaskStatus && url.includes("/api/Server/is-task-running"))
      return url.includes("methodName=")
        ? new Response("The methodName field is required.", { status: 400 })
        : Response.json(false);
    if (url.includes("/api/Server/is-task-running?")) {
      const methodName = new URL(url).searchParams.get("methodName");
      if (
        methodName !== "GenerateCoversForSeries" ||
        kavita.coverTaskReads === 0
      )
        return Response.json(false);
      if (--kavita.coverTaskReads === 0) regenerate();
      return Response.json(true);
    }
    if (url.endsWith(`/api/Series/${seriesId}`)) {
      if (legacyReadsLeft !== null && --legacyReadsLeft <= 0) {
        legacyReadsLeft = null;
        regenerate();
      }
      return Response.json({
        id: seriesId,
        libraryId: 7,
        name: "Coverless",
        sortName: "Coverless",
        folderPath: options.folderPath,
        coverImage: kavita.cover.token,
        coverImageLocked: kavita.cover.locked,
      });
    }
    if (url.includes("/api/Series/metadata?"))
      return Response.json({ ...EMPTY_METADATA, seriesId });
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json(
        (
          options.files ??
          fs
            .readdirSync(options.folderPath)
            .map((name) => path.join(options.folderPath, name))
        ).map((filePath, index) => ({ id: index + 1, files: [{ filePath }] }))
      );
    if (url.includes("/api/Library/libraries"))
      return Response.json([
        {
          id: 7,
          name: "Doujins",
          type: 0,
          folders: [dataDir, "/kavita/Doujins"],
        },
      ]);
    if (url.includes("/api/Image/series-cover"))
      // Kavita refuses to serve a cover it does not have.
      return kavita.cover.image
        ? new Response(kavita.cover.image, {
            headers: { "content-type": "image/png" },
          })
        : Response.json("no-cover-image", { status: 400 });
    if (url.endsWith("/api/Series/refresh-metadata") && method === "POST") {
      if (options.legacyTaskStatus)
        legacyReadsLeft = options.legacyTaskStatus.coverAfterSeriesReads;
      else if (options.refreshReads)
        kavita.coverTaskReads = options.refreshReads;
      else regenerate();
      return new Response(null, { status: 200 });
    }
    if (url.endsWith("/api/Upload/series") && method === "POST") {
      const upload = body as { url: string; lockCover: boolean };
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

const repair = (seriesId: number) =>
  api.request(`/series/${seriesId}/cover-repair`, { method: "POST" });

async function history(seriesId: number) {
  const list: { items: { id: string; origin: string }[] } = await readJson(
    await api.request(`/series/${seriesId}/metadata-history`)
  );
  return list.items;
}

async function historyCovers(seriesId: number, operationId: string) {
  const detail: {
    covers: {
      series: {
        before: { state: string };
        after: { state: string; assetId: string | null };
      };
    };
  } = await readJson(
    await api.request(`/series/${seriesId}/metadata-history/${operationId}`)
  );
  return detail.covers.series;
}

const posts = (kavita: FakeKavita) =>
  kavita.requests
    .filter((request) => request.method === "POST")
    .map((request) => new URL(request.url).pathname);

test("Kavita regenerates a cover even when the series folder is unreachable", async () => {
  const kavita = fakeKavita({
    folderPath: "/kavita/Doujins/Regenerated remotely",
    regenerates: true,
  });

  const res = await repair(kavita.seriesId);

  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), {
    status: "repaired",
    path: "kavita-refresh",
  });
  assert.deepEqual(posts(kavita), ["/api/Series/refresh-metadata"]);
  const refresh = kavita.requests.find((request) =>
    request.url.endsWith("/api/Series/refresh-metadata")
  );
  assert.deepEqual(refresh?.body, {
    libraryId: 7,
    seriesId: kavita.seriesId,
    forceUpdate: true,
    forceColorscape: false,
  });
  const [entry] = await history(kavita.seriesId);
  assert.equal(entry.origin, "cover-regenerated");
  const covers = await historyCovers(kavita.seriesId, entry.id);
  assert.equal(covers.before.state, "absent");
  assert.equal(covers.after.state, "captured");
});

test("when the refresh leaves no cover, the first readable page in the exact folder is uploaded unlocked", async () => {
  const dir = seriesFolder("First page");
  fs.writeFileSync(path.join(dir, "Chapter 0.cbz"), "not a zip");
  const kavita = fakeKavita({
    folderPath: dir,
    regenerates: false,
  });

  const res = await repair(kavita.seriesId);

  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), {
    status: "repaired",
    path: "first-page",
  });
  assert.deepEqual(posts(kavita), [
    "/api/Series/refresh-metadata",
    "/api/Upload/series",
  ]);
  const upload = kavita.requests.find((request) =>
    request.url.endsWith("/api/Upload/series")
  );
  assert.deepEqual(upload?.body, {
    id: kavita.seriesId,
    url: firstPage.toString("base64"),
    lockCover: false,
  });
  const [entry] = await history(kavita.seriesId);
  assert.equal(entry.origin, "cover-first-page");
  const covers = await historyCovers(kavita.seriesId, entry.id);
  assert.equal(covers.before.state, "absent");
  assert.equal(covers.after.state, "captured");
  assert.equal(
    covers.after.assetId,
    createHash("sha256").update(firstPage).digest("hex")
  );
  const served = await api.request(`/kavita/series/${kavita.seriesId}/cover`);
  assert.equal(served.status, 200);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), firstPage);
});

test("the first page comes from the mapped folder when a guessed folder also exists", async () => {
  seriesFolder("Mapped series");
  const mappedRoot = path.join(dataDir, "Mounted library");
  const mappedFolder = path.join(mappedRoot, "Mapped series");
  fs.mkdirSync(mappedFolder, { recursive: true });
  fs.writeFileSync(
    path.join(mappedFolder, "Chapter 1.cbz"),
    buildZip([{ name: "001.png", data: secondPage }])
  );
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: dataDir,
    libraryPathMappings: [
      { kavitaPath: "/kavita/Doujins", localPath: mappedRoot },
    ],
  });
  const kavita = fakeKavita({
    folderPath: "/kavita/Doujins/Mapped series",
    files: ["/kavita/Doujins/Mapped series/Chapter 1.cbz"],
    regenerates: false,
  });

  const res = await repair(kavita.seriesId);

  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), {
    status: "repaired",
    path: "first-page",
  });
  assert.deepEqual(kavita.cover.image, secondPage);
});

test("a guessed folder fails with mount or mapping advice and leaves the cover absent", async () => {
  seriesFolder("Only guessed");
  const kavita = fakeKavita({
    folderPath: "/kavita/Doujins/Only guessed",
    regenerates: false,
  });

  const res = await repair(kavita.seriesId);

  assert.equal(res.status, 422);
  const { error } = await readJson(res);
  assert.match(error, /Kavita folder: \/kavita\/Doujins\/Only guessed/);
  assert.match(error, /Mount Kavita's library folder at the same path/);
  assert.match(error, /add a Library Path Mapping in Settings/);
  assert.deepEqual(posts(kavita), ["/api/Series/refresh-metadata"]);
  assert.deepEqual(kavita.cover, { token: null, image: null, locked: false });
  assert.deepEqual(await history(kavita.seriesId), []);
});

test("an unavailable Library Path Mapping reports its mount even with a guessed folder available", async () => {
  seriesFolder("Unavailable mapping");
  const mappedRoot = path.join(dataDir, "Missing mount");
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: dataDir,
    libraryPathMappings: [
      { kavitaPath: "/kavita/Doujins", localPath: mappedRoot },
    ],
  });
  const kavita = fakeKavita({
    folderPath: "/kavita/Doujins/Unavailable mapping",
    regenerates: false,
  });

  const res = await repair(kavita.seriesId);

  assert.equal(res.status, 422);
  const { error } = await readJson(res);
  assert.ok(
    error.includes(path.join(mappedRoot, "Unavailable mapping")),
    error
  );
  assert.match(error, /mapped library folder is mounted and accessible/);
  assert.deepEqual(posts(kavita), ["/api/Series/refresh-metadata"]);
  assert.equal(kavita.cover.token, null);
  assert.deepEqual(await history(kavita.seriesId), []);
});

test("reachable archives without a readable first page fail with their own reason and change nothing", async () => {
  const dir = path.join(dataDir, "No pages");
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, "Chapter 1.cbz"),
    buildZip([{ name: "ComicInfo.xml", data: Buffer.from("<ComicInfo/>") }])
  );
  fs.writeFileSync(path.join(dir, "Chapter 2.cbz"), "not a zip");
  const kavita = fakeKavita({ folderPath: dir, regenerates: false });

  const res = await repair(kavita.seriesId);

  assert.equal(res.status, 422);
  const { error } = await readJson(res);
  assert.match(
    error,
    /none of the series' 2 CBZ files has a readable first page/
  );
  assert.ok(error.includes(dir), error);
  assert.doesNotMatch(error, /cannot access|Mount/);
  assert.deepEqual(posts(kavita), ["/api/Series/refresh-metadata"]);
  assert.deepEqual(kavita.cover, { token: null, image: null, locked: false });
  assert.deepEqual(await history(kavita.seriesId), []);
});

test("a series that already has a cover is left alone", async () => {
  const kavita = fakeKavita({
    folderPath: seriesFolder("Has cover"),
    regenerates: true,
    cover: { token: "existing.png", image: secondPage, locked: true },
  });

  const res = await repair(kavita.seriesId);

  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), { status: "present" });
  assert.deepEqual(posts(kavita), []);
  assert.deepEqual(await history(kavita.seriesId), []);
});

async function protectCover(seriesId: number): Promise<void> {
  const res = await api.request(`/series/${seriesId}/field-locks`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lockedFields: ["cover"], expectedRevision: 0 }),
  });
  assert.equal(res.status, 200);
}

test("Use first page repairs a protected cover: the click is the approval", async () => {
  const kavita = fakeKavita({
    folderPath: seriesFolder("Protected manual"),
    regenerates: false,
  });
  await protectCover(kavita.seriesId);

  const res = await repair(kavita.seriesId);

  assert.deepEqual(await readJson(res), {
    status: "repaired",
    path: "first-page",
  });
  assert.deepEqual(kavita.cover, {
    token: `upload${kavita.seriesId}.png`,
    image: firstPage,
    locked: false,
  });
});

test("automatic repair skips a protected cover and records nothing", async () => {
  const kavita = fakeKavita({
    folderPath: seriesFolder("Protected automatic"),
    regenerates: true,
  });
  await protectCover(kavita.seriesId);

  const outcome = await repairSeriesCover(
    new KavitaClient("https://kavita.example", "secret"),
    kavita.seriesId,
    { respectFieldPolicy: true }
  );

  assert.deepEqual(outcome, { status: "protected" });
  assert.deepEqual(posts(kavita), []);
  assert.deepEqual(await history(kavita.seriesId), []);
});

/** Run `body` with a production-length refresh timeout, so a repair that waits it out fails the test's time bound. */
async function withProductionTimeout<T>(body: () => Promise<T>): Promise<T> {
  const saved = { ...coverRepairTiming };
  Object.assign(coverRepairTiming, { timeoutMs: 20_000 });
  try {
    return await body();
  } finally {
    Object.assign(coverRepairTiming, saved);
  }
}

test("in a folder several series share, only the series' own first page is uploaded", async () => {
  const dir = seriesFolder("Shared by two");
  const own = path.join(dir, "Chapter 2.cbz");
  const kavita = fakeKavita({
    folderPath: dir,
    files: [own],
    regenerates: false,
  });
  assert.equal((await repair(kavita.seriesId)).status, 200);
  assert.deepEqual(kavita.cover.image, secondPage);

  // Nothing says which of the files is the series' own.
  const unknown = fakeKavita({
    folderPath: dir,
    files: [],
    regenerates: false,
  });
  const res = await repair(unknown.seriesId);
  assert.notEqual(res.status, 200);
  assert.match(
    (await readJson(res)).error,
    /does not list any file .* under this series/
  );
  assert.deepEqual(posts(unknown), ["/api/Series/refresh-metadata"]);
});

/** Series DTO reads before Kavita was asked to refresh the cover. */
const dtoReadsBeforeRefresh = (kavita: FakeKavita) => {
  const refresh = kavita.requests.findIndex((request) =>
    request.url.endsWith("/api/Series/refresh-metadata")
  );
  return kavita.requests
    .slice(0, refresh)
    .filter((request) => request.url.endsWith(`/api/Series/${kavita.seriesId}`))
    .length;
};

test("once Kavita's cover task finishes without a cover, the first page is uploaded at once", async () => {
  const kavita = fakeKavita({
    folderPath: seriesFolder("Prompt fallback"),
    regenerates: false,
    refreshReads: 3,
  });

  const startedAt = Date.now();
  const res = await withProductionTimeout(async () => repair(kavita.seriesId));

  assert.ok(Date.now() - startedAt < 5_000, "repair waited out the timeout");
  assert.deepEqual(await readJson(res), {
    status: "repaired",
    path: "first-page",
  });
  assert.equal(kavita.coverTaskReads, 0, "Kavita's cover task was not awaited");
  assert.deepEqual(posts(kavita), [
    "/api/Series/refresh-metadata",
    "/api/Upload/series",
  ]);
  assert.equal(
    dtoReadsBeforeRefresh(kavita),
    1,
    "the series DTO is read once before the refresh"
  );
  const [entry] = await history(kavita.seriesId);
  assert.equal(entry.origin, "cover-first-page");
  const covers = await historyCovers(kavita.seriesId, entry.id);
  assert.equal(covers.before.state, "absent");
  assert.equal(covers.after.state, "captured");
});

test("a cover Kavita generates during its cover task is kept and no first page is uploaded", async () => {
  const kavita = fakeKavita({
    folderPath: seriesFolder("Slow regeneration"),
    regenerates: true,
    refreshReads: 3,
  });

  const startedAt = Date.now();
  const res = await withProductionTimeout(async () => repair(kavita.seriesId));

  assert.ok(Date.now() - startedAt < 5_000, "repair waited out the timeout");
  assert.deepEqual(await readJson(res), {
    status: "repaired",
    path: "kavita-refresh",
  });
  assert.deepEqual(posts(kavita), ["/api/Series/refresh-metadata"]);
  assert.deepEqual(kavita.cover.image, regenerated);
  const [entry] = await history(kavita.seriesId);
  assert.equal(entry.origin, "cover-regenerated");
  const covers = await historyCovers(kavita.seriesId, entry.id);
  assert.equal(covers.before.state, "absent");
  assert.equal(covers.after.state, "captured");
});

test("on Kavita that cannot report its cover task, repair polls for the cover instead of uploading the first page", async () => {
  const kavita = fakeKavita({
    folderPath: seriesFolder("Legacy task status"),
    regenerates: true,
    legacyTaskStatus: { coverAfterSeriesReads: 3 },
  });

  const res = await withProductionTimeout(async () => repair(kavita.seriesId));

  assert.deepEqual(await readJson(res), {
    status: "repaired",
    path: "kavita-refresh",
  });
  assert.deepEqual(posts(kavita), ["/api/Series/refresh-metadata"]);
  assert.deepEqual(kavita.cover.image, regenerated);
  assert.ok(
    !kavita.requests.some(
      (request) =>
        request.url === "https://kavita.example/api/Server/is-task-running"
    ),
    "the bare call only knows scan tasks, so it is not asked about covers"
  );
});
