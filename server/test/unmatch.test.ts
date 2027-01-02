import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { eq } from "drizzle-orm";
import type { KavitaClient } from "../src/kavita/client.js";
import { coverImage as pngFixture } from "./fixtures/coverImage.js";
import { readJson, sendJson } from "./helpers/json.js";
import { emptyKavitaMetadata } from "./helpers/kavita.js";

const { initDb, getDb, pruneDatabase, schema } =
  await import("../src/db/index.js");
const { removeSeriesMatch } = await import("../src/services/unmatch.js");
initDb();

const { setKavitaConnection, setDownloaderSettings, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { api } = await import("../src/routes/api.js");
const { buildZip } = await import("./helpers/zip.js");
const { coverRepairTiming } =
  await import("../src/services/coverRepairWithinLock.js");

setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: dataDir });
Object.assign(coverRepairTiming, { pollMs: 5, settleMs: 10, timeoutMs: 60 });

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubKavita(
  requests: Array<{ url: string; init?: RequestInit }> = []
): void {
  let coverLocked = true,
    coverImage: string | null = "series.png";
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.includes("/api/Server/server-info-slim"))
      return Response.json({
        kavitaVersion: "0.9.1",
        installId: "unmatch-install",
      });
    if (url.includes("/api/Server/is-task-running?"))
      return Response.json(false);
    const m = url.match(/\/api\/Series\/(\d+)$/);
    if (m)
      return Response.json({
        id: Number(m[1]),
        libraryId: 1,
        name: `Series ${m[1]}`,
        sortName: `Series ${m[1]}`,
        coverImageLocked: coverLocked,
        coverImage,
      });
    if (url.includes("/api/Image/series-cover"))
      return coverImage
        ? new Response(
            Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6XxkAAAAASUVORK5CYII=",
              "base64"
            ),
            { headers: { "content-type": "image/png" } }
          )
        : new Response(null, { status: 404 });
    if (url.endsWith("/api/Upload/series")) {
      coverLocked = false;
      coverImage = null;
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/Series/refresh-metadata")) {
      coverImage = "regenerated.png";
      return new Response(null, { status: 200 });
    }
    if (url.endsWith("/api/Upload/volume")) return Response.json({ ok: true });
    if (url.includes("/api/Series/metadata?"))
      return Response.json({
        id: 1,
        seriesId: 7,
        summary: "Provider summary",
        genres: [{ id: 1, title: "Action" }],
        tags: [
          { id: 2, title: "Provider tag" },
          { id: 3, title: "User tag" },
        ],
        writers: [{ id: 4, name: "Provider Writer" }],
        coverArtists: [],
        publishers: [],
        characters: [],
        pencillers: [{ id: 5, name: "Provider Artist" }],
        inkers: [],
        imprints: [],
        colorists: [],
        letterers: [],
        editors: [],
        translators: [],
        teams: [],
        locations: [],
        ageRating: 0,
        releaseYear: 2024,
        language: "en",
        maxCount: 0,
        totalCount: 0,
        publicationStatus: 2,
        webLinks: "https://provider.example",
        languageLocked: true,
        summaryLocked: true,
        ageRatingLocked: false,
        publicationStatusLocked: true,
        genresLocked: true,
        tagsLocked: true,
        writerLocked: true,
        characterLocked: false,
        coloristLocked: false,
        editorLocked: false,
        inkerLocked: false,
        imprintLocked: false,
        lettererLocked: false,
        pencillerLocked: true,
        publisherLocked: false,
        translatorLocked: false,
        teamLocked: false,
        locationLocked: false,
        coverArtistLocked: false,
        releaseYearLocked: true,
      });
    if (url.includes("/api/Series/volumes?"))
      return Response.json([{ id: 71, minNumber: 1, maxNumber: 1 }]);
    if (init?.method === "POST") return Response.json({ ok: true });
    throw new Error("unexpected fetch in unmatch test: " + url);
  }) as typeof fetch;
}

describe("DELETE /series/:id/match (manual unmatch)", () => {
  it("returns 503 when Kavita is not configured", async () => {
    const res = await api.request("/series/7/match", { method: "DELETE" });
    assert.equal(res.status, 503);
  });

  it("removes H-Tosho metadata and covers before dropping the match", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    stubKavita(requests);
    setKavitaConnection({ baseUrl: "http://kavita.test", apiKey: "test-key" });
    getDb()
      .insert(schema.seriesMatches)
      .values({
        kavitaSeriesId: 7,
        status: "matched",
        providerId: "mangadex",
        providerSeriesId: "md-1",
        matchScore: 0.9,
        metadataJson: JSON.stringify({
          providerId: "mangadex",
          providerSeriesId: "md-1",
          title: "Provider title",
          summary: "Provider summary",
          genres: ["Action"],
          tags: ["Provider tag"],
          writers: ["Provider Writer"],
          artists: ["Provider Artist"],
          year: 2024,
          language: "en",
          status: "COMPLETED",
          url: "https://provider.example",
          volumeCovers: [{ number: 1, url: "https://covers.example/1.jpg" }],
        }),
      })
      .run();
    getDb()
      .insert(schema.syncHistory)
      .values({
        kavitaSeriesId: 7,
        seriesTitle: "Series 7",
        action: "matched",
        detailsJson: JSON.stringify({
          pushed: [
            "name",
            "summary",
            "genres",
            "tags",
            "writers",
            "artists",
            "releaseYear",
            "language",
            "publicationStatus",
            "webLinks",
          ],
          coverUpdated: true,
          volumeCoversUpdated: 1,
        }),
      })
      .run();

    const res = await api.request("/series/7/match", { method: "DELETE" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      removed: true,
      coverRepair: { status: "repaired", path: "kavita-refresh" },
    });
    assert.equal(
      getDb()
        .select()
        .from(schema.seriesMatches)
        .where(eq(schema.seriesMatches.kavitaSeriesId, 7))
        .get(),
      undefined
    );

    const identity = requests.find((request) =>
      request.url.endsWith("/api/Series/update")
    );
    assert.equal(JSON.parse(String(identity?.init?.body)).nameLocked, false);
    const metadataRequest = requests.find(
      (request) =>
        request.url.endsWith("/api/Series/metadata") &&
        request.init?.method === "POST"
    );
    const metadata = JSON.parse(
      String(metadataRequest?.init?.body)
    ).seriesMetadata;
    assert.equal(metadata.summary, "");
    assert.deepEqual(metadata.genres, []);
    assert.deepEqual(metadata.tags, [{ id: 3, title: "User tag" }]);
    assert.deepEqual(metadata.writers, []);
    assert.deepEqual(metadata.pencillers, []);
    assert.equal(metadata.releaseYear, 0);
    assert.equal(metadata.language, "");
    assert.equal(metadata.publicationStatus, 0);
    assert.equal(metadata.webLinks, "");
    const coverResets = requests.filter((request) =>
      request.url.includes("/api/Upload/")
    );
    assert.deepEqual(
      coverResets.map((request) => JSON.parse(String(request.init?.body))),
      [
        { id: 7, url: "", lockCover: false },
        { id: 71, url: "", lockCover: false },
      ]
    );
    assert.ok(
      requests.some((request) => request.url.endsWith("/api/Series/scan"))
    );
    const history = getDb()
      .select()
      .from(schema.syncHistory)
      .where(eq(schema.syncHistory.kavitaSeriesId, 7))
      .all();
    assert.equal(history.at(-1)?.action, "unmatched");
  });

  it("is a no-op when the series has no match row", async () => {
    stubKavita();

    const res = await api.request("/series/8/match", { method: "DELETE" });
    assert.equal(res.status, 200);
    // Only the successful unmatch above added history.
    assert.equal(
      getDb()
        .select()
        .from(schema.syncHistory)
        .all()
        .filter((entry) => entry.action === "unmatched").length,
      1
    );
  });

  it("rejects invalid series ids", async () => {
    stubKavita();
    const res = await api.request("/series/abc/match", { method: "DELETE" });
    assert.equal(res.status, 400);
  });
});

const providerCover = pngFixture(10, 10, 10);
const regenerated = pngFixture(20, 200, 40);
const firstPage = pngFixture(200, 30, 30, 4, 6);

const EMPTY_METADATA = emptyKavitaMetadata();

let nextSeriesId = 500;

/** A real series folder of CBZ chapters under the download directory. */
function seriesFolder(name: string): string {
  const dir = path.join(dataDir, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, "Chapter 1.cbz"),
    buildZip([{ name: "001.png", data: firstPage }])
  );
  return dir;
}

interface CoverKavita {
  seriesId: number;
  requests: { method: string; url: string; body: unknown }[];
  cover: { token: string | null; image: Buffer | null; locked: boolean };
}

/**
 * Kavita for one series whose cover H-Tosho applied from a provider.
 * `regenerates` is what Kavita's forced metadata refresh produces after the
 * unmatch reset the cover: a generated cover, or still nothing.
 */
function coverKavita(options: {
  folderPath: string;
  regenerates: boolean;
}): CoverKavita {
  setKavitaConnection({ baseUrl: "http://kavita.test", apiKey: "test-key" });
  const seriesId = nextSeriesId++;
  const kavita: CoverKavita = {
    seriesId,
    requests: [],
    cover: { token: "provider.png", image: providerCover, locked: true },
  };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body: unknown =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    kavita.requests.push({ method, url, body });
    if (url.includes("/api/Server/server-info-slim"))
      return Response.json({ kavitaVersion: "0.9.1", installId: "unmatch" });
    if (url.includes("/api/Server/is-task-running?"))
      return Response.json(false);
    if (url.endsWith(`/api/Series/${seriesId}`))
      return Response.json({
        id: seriesId,
        libraryId: 7,
        name: "Matched",
        sortName: "Matched",
        folderPath: options.folderPath,
        coverImage: kavita.cover.token,
        coverImageLocked: kavita.cover.locked,
      });
    if (url.includes("/api/Search/chapters-by-series?"))
      return Response.json([
        {
          files: [{ filePath: path.join(options.folderPath, "Chapter 1.cbz") }],
        },
      ]);
    if (url.includes("/api/Series/metadata?"))
      return Response.json({ ...EMPTY_METADATA, seriesId });
    if (url.includes("/api/Library/libraries"))
      return Response.json([
        { id: 7, name: "Doujins", type: 0, folders: [dataDir] },
      ]);
    if (url.includes("/api/Image/series-cover"))
      return kavita.cover.image
        ? new Response(kavita.cover.image, {
            headers: { "content-type": "image/png" },
          })
        : Response.json("no-cover-image", { status: 400 });
    if (url.endsWith("/api/Series/refresh-metadata") && method === "POST") {
      if (options.regenerates)
        kavita.cover = {
          token: `v${seriesId}.png`,
          image: regenerated,
          locked: false,
        };
      return new Response(null, { status: 200 });
    }
    if (url.endsWith("/api/Upload/series") && method === "POST") {
      const upload = body as { url: string; lockCover: boolean };
      kavita.cover = upload.url
        ? {
            token: `upload${seriesId}.png`,
            image: Buffer.from(upload.url, "base64"),
            locked: upload.lockCover,
          }
        : { token: null, image: null, locked: upload.lockCover };
      return Response.json("");
    }
    if (url.endsWith("/api/Series/scan") && method === "POST")
      return new Response(null, { status: 200 });
    throw new Error(`Unexpected Kavita request: ${method} ${url}`);
  }) as typeof fetch;
  return kavita;
}

/** A match whose last sync applied the provider cover. */
function matchWithAppliedCover(seriesId: number): void {
  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: seriesId,
      status: "matched",
      providerId: "mangadex",
      providerSeriesId: `md-${seriesId}`,
      matchScore: 0.9,
      metadataJson: JSON.stringify({
        providerId: "mangadex",
        providerSeriesId: `md-${seriesId}`,
        title: "Provider title",
      }),
    })
    .run();
  getDb()
    .insert(schema.syncHistory)
    .values({
      kavitaSeriesId: seriesId,
      seriesTitle: "Matched",
      action: "matched",
      detailsJson: JSON.stringify({ pushed: [], coverUpdated: true }),
    })
    .run();
}

const unmatchSeries = (seriesId: number) =>
  api.request(`/series/${seriesId}/match`, { method: "DELETE" });

async function historyOrigins(seriesId: number): Promise<string[]> {
  const list: { items: { origin: string }[] } = await readJson(
    await api.request(`/series/${seriesId}/metadata-history`)
  );
  return list.items.map((item) => item.origin);
}

const posts = (kavita: CoverKavita) =>
  kavita.requests
    .filter((request) => request.method === "POST")
    .map((request) => new URL(request.url).pathname);

describe("unmatch repairs the series cover it resets", () => {
  it("leaves the series with the cover Kavita regenerates, recorded as its own history entry", async () => {
    const kavita = coverKavita({
      folderPath: seriesFolder("Regenerated after unmatch"),
      regenerates: true,
    });
    matchWithAppliedCover(kavita.seriesId);

    const res = await unmatchSeries(kavita.seriesId);

    assert.equal(res.status, 200);
    assert.deepEqual(await readJson(res), {
      ok: true,
      removed: true,
      coverRepair: { status: "repaired", path: "kavita-refresh" },
    });
    assert.deepEqual(posts(kavita), [
      "/api/Upload/series",
      "/api/Series/scan",
      "/api/Series/refresh-metadata",
    ]);
    assert.deepEqual(kavita.cover.image, regenerated);
    assert.deepEqual(await historyOrigins(kavita.seriesId), [
      "cover-regenerated",
      "unmatch",
    ]);
  });

  it("leaves a protected cover neither reset nor repaired", async () => {
    const kavita = coverKavita({
      folderPath: seriesFolder("Protected unmatch"),
      regenerates: true,
    });
    matchWithAppliedCover(kavita.seriesId);
    const protect = await sendJson(
      api,
      "PUT",
      `/series/${kavita.seriesId}/field-locks`,
      { lockedFields: ["cover"], expectedRevision: 0 }
    );
    assert.equal(protect.status, 200);

    const res = await unmatchSeries(kavita.seriesId);

    assert.deepEqual(await readJson(res), {
      ok: true,
      removed: true,
      coverRepair: { status: "protected" },
    });
    assert.deepEqual(posts(kavita), ["/api/Series/scan"]);
    assert.deepEqual(kavita.cover.image, providerCover);
    assert.deepEqual(await historyOrigins(kavita.seriesId), ["unmatch"]);
  });

  it("reports a failed repair and still completes the unmatch", async () => {
    const kavita = coverKavita({
      folderPath: "/kavita/Doujins/Not mounted here",
      regenerates: false,
    });
    matchWithAppliedCover(kavita.seriesId);

    const res = await unmatchSeries(kavita.seriesId);

    assert.equal(res.status, 200);
    const body = await readJson(res);
    assert.equal(body.removed, true);
    assert.equal(body.coverRepair.status, "failed");
    assert.match(
      body.coverRepair.error,
      /Kavita folder: \/kavita\/Doujins\/Not mounted here/
    );
    assert.match(
      body.coverRepair.error,
      /add a Library Path Mapping in Settings/
    );
    assert.equal(
      getDb()
        .select()
        .from(schema.seriesMatches)
        .where(eq(schema.seriesMatches.kavitaSeriesId, kavita.seriesId))
        .get(),
      undefined
    );
    assert.deepEqual(await historyOrigins(kavita.seriesId), ["unmatch"]);
  });
});

function recordSyncHistory(action: string, details: unknown) {
  getDb()
    .insert(schema.syncHistory)
    .values({
      kavitaSeriesId: 7,
      action,
      detailsJson: JSON.stringify(details),
    })
    .run();
}

function unmatchClient(resets: number[]) {
  return {
    getSeriesDto: async () => ({ id: 7, libraryId: 1, name: "Fixture" }),
    getSeriesMetadata: async () => ({ summary: null }),
    getSeriesById: async () => ({ id: 7, libraryId: 1, name: "Fixture" }),
    removeSeriesMetadata: async () => {},
    resetSeriesCover: async () => resets.push(7),
    resetVolumeCover: async (id: number) => resets.push(id),
    getVolumes: async () => [
      { id: 71, number: 1 },
      { id: 72, number: 2 },
    ],
    scanSeries: async () => {},
  } as unknown as KavitaClient;
}

describe("unmatch cover and metadata ownership", () => {
  beforeEach(() => {
    getDb().delete(schema.seriesMatches).run();
    getDb().delete(schema.syncHistory).run();
    getDb()
      .insert(schema.seriesMatches)
      .values({
        kavitaSeriesId: 7,
        status: "matched",
        metadataJson: JSON.stringify({
          title: "Fixture",
          genres: [],
          tags: [],
          writers: [],
          artists: [],
          volumeCovers: [{ number: 1, url: "https://cover.test/1" }],
        }),
      })
      .run();
  });

  test("an earlier unmatch ends cover ownership, including when the current match excludes covers", async () => {
    recordSyncHistory("matched", {
      coverUpdated: true,
      volumeCoversUpdated: 1,
    });
    recordSyncHistory("unmatched", {});
    recordSyncHistory("matched", {
      coverUpdated: false,
      volumeCoversUpdated: 0,
    });
    const resets: number[] = [];
    await removeSeriesMatch(unmatchClient(resets), 7);
    assert.deepEqual(resets, []);
  });

  test("only successfully applied volume covers are reset, even after another sync excludes covers", async () => {
    recordSyncHistory("matched", {
      volumeCoversUpdated: 1,
      volumeCoverIds: [71],
    });
    recordSyncHistory("updated", {
      volumeCoversUpdated: 0,
      volumeCoverIds: [],
    });
    const resets: number[] = [];
    await removeSeriesMatch(unmatchClient(resets), 7);
    assert.deepEqual(resets, [71]);
  });

  test("legacy history limits volume resets to covers in saved provider metadata", async () => {
    recordSyncHistory("matched", { volumeCoversUpdated: 1 });
    const resets: number[] = [];
    await removeSeriesMatch(unmatchClient(resets), 7);
    assert.deepEqual(resets, [71]);
  });

  const SAVED = {
    title: "Fixture",
    summary: "Provider summary",
    genres: ["Action"],
    tags: ["Provider tag"],
    writers: [],
    artists: [],
    url: "https://provider.test/7",
    coverUrl: "https://cover.test/series",
    volumeCovers: [
      { number: 1, url: "https://cover.test/1" },
      { number: 2, url: "https://cover.test/2" },
    ],
  };

  /** Unmatch series 7 when Kavita has these locks, and report what was taken back. */
  async function unmatchWithLocks(locks: {
    cover: boolean;
    volumes: number[];
    summary: boolean;
    genres: boolean;
  }) {
    getDb()
      .update(schema.seriesMatches)
      .set({
        providerId: "mangadex",
        providerSeriesId: "md-7",
        metadataJson: JSON.stringify(SAVED),
      })
      .run();
    const resets: number[] = [];
    const removed: string[] = [];
    await removeSeriesMatch(
      Object.assign(unmatchClient(resets), {
        getSeriesDto: async () => ({
          id: 7,
          libraryId: 1,
          name: "Fixture",
          nameLocked: false,
          coverImage: "cover.png",
          coverImageLocked: locks.cover,
        }),
        getSeriesMetadata: async () => ({
          summary: "Provider summary",
          summaryLocked: locks.summary,
          genres: [{ id: 1, title: "Action" }],
          genresLocked: locks.genres,
          tags: [],
          tagsLocked: false,
        }),
        removeSeriesMetadata: async (
          _id: number,
          _applied: unknown,
          fields: string[]
        ) => removed.push(...fields),
        getVolumes: async () =>
          [71, 72, 73].map((id) => ({
            id,
            number: id - 70,
            coverImageLocked: locks.volumes.includes(id),
          })),
      }),
      7
    );
    return { resets, removed };
  }

  // Kavita has no lock for links, and removal only takes the match's own link.
  test("a match without sync history takes back what Kavita still has locked", async () => {
    assert.deepEqual(
      await unmatchWithLocks({
        cover: true,
        // Volume 3 has no saved provider cover, so its lock is the user's.
        volumes: [71, 73],
        summary: true,
        genres: false,
      }),
      { resets: [7, 71], removed: ["summary", "webLinks"] }
    );
  });

  test("a match without sync history leaves an unlocked cover alone", async () => {
    assert.deepEqual(
      await unmatchWithLocks({
        cover: false,
        volumes: [],
        summary: false,
        genres: false,
      }),
      { resets: [], removed: ["webLinks"] }
    );
  });

  test("sync history that left the covers out keeps a cover the user locked", async () => {
    recordSyncHistory("updated", { pushed: ["genres"], coverUpdated: false });
    assert.deepEqual(
      await unmatchWithLocks({
        cover: true,
        volumes: [71],
        summary: true,
        genres: true,
      }),
      { resets: [], removed: ["genres"] }
    );
  });

  test("sync history expires after 90 days only for series without a match", async () => {
    const createdAt = "2020-01-01 00:00:00";
    getDb()
      .insert(schema.seriesMatches)
      .values({ kavitaSeriesId: 8, status: "unmatched" })
      .run();
    getDb()
      .update(schema.seriesMatches)
      .set({ providerId: "mangadex" })
      .where(eq(schema.seriesMatches.kavitaSeriesId, 7))
      .run();
    for (const kavitaSeriesId of [7, 8, 9])
      getDb()
        .insert(schema.syncHistory)
        .values({ kavitaSeriesId, action: "matched", createdAt })
        .run();
    pruneDatabase();
    assert.deepEqual(
      getDb()
        .select({ id: schema.syncHistory.kavitaSeriesId })
        .from(schema.syncHistory)
        .all(),
      [{ id: 7 }]
    );
  });
});
