import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { readJson } from "./helpers/json.js";

// DATA_DIR is read when the db module loads, so set it before importing.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-listing-cache-"));
process.env.HTOSHO_DATA_DIR = path.join(root, "data");
const { initDb, closeDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
const { setKavitaConnection, getKavitaConnection } =
  await import("../src/services/settings.js");
const { upsertMatch } = await import("../src/services/matchRecords.js");
const { invalidateSeriesArtists } =
  await import("../src/services/seriesArtists.js");
const { invalidateSeriesCoverCache } =
  await import("../src/services/seriesCoverCache.js");
const { jobQueue } = await import("../src/jobs/queue.js");
initDb();
after(() => {
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

const originalFetch = globalThis.fetch;
/** Times Kavita was asked for a library's series since the test began. */
let seriesFetches = 0;
/** Read through a call, so assertions on one count don't narrow the next. */
const fetchesSoFar = () => seriesFetches;
/** Series names Kavita reports; tests rename them to tell fresh reads apart. */
let names: string[] = [];
let connection = 0;
/** Kavita answers series reads only once this settles. */
let kavitaAnswers: Promise<void> = Promise.resolve();

beforeEach(() => {
  // A fresh connection per test, so no test reads another's cached listing.
  setKavitaConnection({
    baseUrl: `https://listing-cache-${++connection}.kavita.local`,
    apiKey: "listing-secret",
  });
  seriesFetches = 0;
  kavitaAnswers = Promise.resolve();
  names = Array.from(
    { length: 40 },
    (_, i) => `Listing Series ${i} with padded title`
  );
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/Series/all-v2")) {
      seriesFetches++;
      const snapshot = [...names];
      await kavitaAnswers;
      return Response.json(
        snapshot.map((name, i) => ({
          id: 900 + i,
          libraryId: 3,
          name,
          coverImage: "cover.png",
        }))
      );
    }
    if (url.includes("/Series/metadata"))
      return Response.json({
        pencillers: [],
        inkers: [],
        writers: [],
        tags: [],
      });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const listing = (headers?: Record<string, string>) =>
  api.request("/kavita/libraries/3/series", { headers });

test("a repeat request for an unchanged library listing is served without asking Kavita again", async () => {
  const first = await listing();
  assert.equal(first.status, 200);
  const firstRows = await readJson(first);
  assert.equal(firstRows.length, 40);
  assert.equal(seriesFetches, 1);

  const repeat = await listing();
  assert.equal(repeat.status, 200);
  assert.deepEqual(await readJson(repeat), firstRows);
  assert.equal(repeat.headers.get("etag"), first.headers.get("etag"));
  assert.equal(seriesFetches, 1, "the repeat is served from the cache");
});

test("a cached listing negotiates Brotli, gzip and identity and answers a matching If-None-Match with 304", async () => {
  const identity = await listing();
  const json = await identity.text();
  assert.ok(json.length >= 1024, "large enough to be compressed");
  assert.equal(identity.headers.get("content-encoding"), null);
  assert.equal(Number(identity.headers.get("content-length")), json.length);
  const etag = identity.headers.get("etag")!;
  assert.ok(etag);

  const br = await listing({ "Accept-Encoding": "gzip, br" });
  assert.equal(br.status, 200);
  assert.equal(br.headers.get("content-encoding"), "br");
  assert.match(br.headers.get("vary") ?? "", /Accept-Encoding/);
  assert.equal(br.headers.get("etag"), etag);
  const brBytes = Buffer.from(await br.arrayBuffer());
  assert.equal(Number(br.headers.get("content-length")), brBytes.length);
  assert.equal(brotliDecompressSync(brBytes).toString("utf8"), json);

  const gzip = await listing({ "Accept-Encoding": "gzip, br;q=0" });
  assert.equal(gzip.headers.get("content-encoding"), "gzip");
  const gzipBytes = Buffer.from(await gzip.arrayBuffer());
  assert.equal(Number(gzip.headers.get("content-length")), gzipBytes.length);
  assert.equal(gunzipSync(gzipBytes).toString("utf8"), json);

  const plain = await listing({ "Accept-Encoding": "identity" });
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.equal(await plain.text(), json);

  for (const tag of [etag, etag.replace(/^W\//, "")]) {
    const revalidated = await listing({
      "If-None-Match": tag,
      "Accept-Encoding": "br",
    });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.headers.get("etag"), etag);
    assert.equal(revalidated.headers.get("content-encoding"), null);
    assert.equal((await revalidated.arrayBuffer()).byteLength, 0);
  }
  const otherTag = await listing({ "If-None-Match": 'W/"stale"' });
  assert.equal(otherTag.status, 200);
  assert.equal(await otherTag.text(), json);
  assert.equal(
    seriesFetches,
    1,
    "every request after the first is a cache hit"
  );
});

/** Cache the listing, apply `write`, and report what the next request sees. */
async function afterWrite(write: () => void | Promise<void>) {
  await (await listing()).arrayBuffer();
  assert.equal(seriesFetches, 1);
  names[5] = "Renamed in Kavita";
  await write();
  const rows = await readJson(await listing());
  return {
    refetched: fetchesSoFar() === 2,
    row: rows.find((row: { id: number }) => row.id === 905),
  };
}

test("a match write drops the cached listings that show the series", async () => {
  const { refetched, row } = await afterWrite(() =>
    upsertMatch({
      kavitaSeriesId: 905,
      status: "matched",
      providerId: "anilist",
      providerSeriesId: "55",
      matchScore: 0.9,
      metadataJson: null,
      errorMessage: null,
    })
  );
  assert.ok(refetched);
  assert.equal(row.status, "matched");
  assert.equal(row.name, "Renamed in Kavita");
});

test("a match write for a series the listing does not show keeps the listing cached", async () => {
  const { refetched } = await afterWrite(() =>
    upsertMatch({
      kavitaSeriesId: 12_345,
      status: "matched",
      providerId: "anilist",
      providerSeriesId: "56",
      matchScore: 0.9,
      metadataJson: null,
      errorMessage: null,
    })
  );
  assert.equal(refetched, false);
});

test("series artist and metadata invalidation drops the cached listing", async () => {
  const { refetched, row } = await afterWrite(() =>
    invalidateSeriesArtists(905)
  );
  assert.ok(refetched);
  assert.equal(row.name, "Renamed in Kavita");
});

test("a series cover invalidation drops the cached listing", async () => {
  const { refetched } = await afterWrite(() => invalidateSeriesCoverCache(905));
  assert.ok(refetched);
});

/** Enqueue a Task that settles at once and wait until it has. */
function settledTask(enqueue: () => void): Promise<void> {
  jobQueue.registerHandler(async () => {});
  return new Promise((resolve) => {
    const stop = jobQueue.onSettled(() => {
      stop();
      resolve();
    });
    enqueue();
  });
}

const tasks: [string, () => void][] = [
  ["scan-new", () => jobQueue.enqueue("scan-new", {})],
  [
    "merge-series",
    () =>
      jobQueue.enqueue("merge-series", {
        seriesId: 905,
        targetDir: path.join(root, "merged"),
        sourceFiles: [path.join(root, "source.cbz")],
      }),
  ],
  ["delete-series", () => jobQueue.enqueue("delete-series", { seriesId: 905 })],
  [
    "delete-archive",
    () =>
      jobQueue.enqueue("delete-archive", {
        seriesId: 905,
        path: path.join(root, "source.cbz"),
      }),
  ],
];
for (const [type, enqueue] of tasks) {
  test(`a settled ${type} Task drops every cached listing`, async () => {
    const { refetched } = await afterWrite(() => settledTask(enqueue));
    assert.ok(refetched);
  });
}

const readOnlyTasks: [string, () => void][] = [
  ["scan-matchable", () => jobQueue.enqueue("scan-matchable", {})],
  ["refresh-matched", () => jobQueue.enqueue("refresh-matched", {})],
  [
    "clear-overrides",
    () => jobQueue.enqueue("clear-overrides", { libraryId: 3 }),
  ],
  [
    "check-watched-searches",
    () => jobQueue.enqueue("check-watched-searches", {}),
  ],
  [
    "find-better-editions",
    () => jobQueue.enqueue("find-better-editions", { seriesId: 905 }),
  ],
];
for (const [type, enqueue] of readOnlyTasks) {
  test(`a settled ${type} Task keeps the cached listings`, async () => {
    const { refetched } = await afterWrite(() => settledTask(enqueue));
    assert.equal(refetched, false);
  });
}

test("a Kavita connection change drops every cached listing", async () => {
  const { refetched } = await afterWrite(() => {
    setKavitaConnection({
      baseUrl: getKavitaConnection().baseUrl,
      apiKey: "rotated-secret",
    });
  });
  assert.ok(refetched);
});

test("concurrent requests share one Kavita read", async () => {
  const responses = await Promise.all([listing(), listing(), listing()]);
  assert.deepEqual(
    responses.map((response) => response.status),
    [200, 200, 200]
  );
  assert.equal(seriesFetches, 1);
});

test("an unrelated series write keeps the pending listing shared and cacheable", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  kavitaAnswers = promise;
  const before = listing();
  while (fetchesSoFar() === 0) await new Promise((r) => setImmediate(r));
  invalidateSeriesCoverCache(12345);
  const during = listing();
  resolve();
  const responses = await Promise.all([before, during, listing()]);
  assert.deepEqual(
    responses.map((response) => response.status),
    [200, 200, 200]
  );
  assert.equal((await listing()).status, 200);
  assert.equal(fetchesSoFar(), 1);
});

test("a listing read before a write lands is not kept", async () => {
  let answer!: () => void;
  kavitaAnswers = new Promise((resolve) => {
    answer = resolve;
  });
  const before = listing();
  while (fetchesSoFar() === 0) await new Promise((r) => setImmediate(r));
  names[5] = "Renamed in Kavita";
  upsertMatch({
    kavitaSeriesId: 905,
    status: "matched",
    providerId: "anilist",
    providerSeriesId: "57",
    matchScore: 0.9,
    metadataJson: null,
    errorMessage: null,
  });
  const concurrent = listing();
  answer();
  const stale = await readJson(await before);
  assert.equal(stale[5].name, "Listing Series 5 with padded title");

  const fresh = await readJson(await concurrent);
  assert.deepEqual(await readJson(await listing()), fresh);
  assert.equal(fetchesSoFar(), 2, "the read that raced the write was dropped");
  assert.equal(fresh[5].name, "Renamed in Kavita");
  assert.equal(fresh[5].status, "matched");
});

test("a pending retry cannot repopulate the cache after a connection change", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  kavitaAnswers = promise;
  const before = listing();
  while (fetchesSoFar() === 0) await new Promise((r) => setImmediate(r));
  invalidateSeriesCoverCache(905);
  const retry = listing();
  await new Promise((r) => setImmediate(r));
  setKavitaConnection({
    baseUrl: getKavitaConnection().baseUrl,
    apiKey: "new-key",
  });
  resolve();
  await Promise.all([before, retry]);
  names[5] = "Fresh after rotation";
  const fresh = await readJson(await listing());
  assert.equal(fresh[5].name, "Fresh after rotation");
});
