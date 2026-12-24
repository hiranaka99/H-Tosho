import assert from "node:assert/strict";
import fs, { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { coverImage as pngFixture } from "./fixtures/coverImage.js";
import { readJson } from "./helpers/json.js";

// Isolated DB before the db module loads (same module-boundary reason as
// syncApply.test.ts): DATA_DIR is a module-level const in db/index.js.
const dataDir = mkdtempSync(path.join(tmpdir(), "htosho-unmatch-"));
process.env.HTOSHO_DATA_DIR = dataDir;
process.env.HTOSHO_COVER_HISTORY_LIMIT_MIB = "256";

const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();

const { setKavitaConnection, setDownloaderSettings, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { api } = await import("../src/routes/api.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { coverRepairTiming } =
  await import("../src/services/coverRepairWithinLock.js");

setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: dataDir });
Object.assign(coverRepairTiming, { pollMs: 5, settleMs: 10, timeoutMs: 60 });

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubKavita(
  requests: Array<{ url: string; init?: RequestInit }> = [],
  failVolumeRead = false
): void {
  let coverLocked = true,
    coverImage: string | null = "series.png",
    volumeLocked = true,
    volumeImage: string | null = "volume.png";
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
    if (url.endsWith("/api/Upload/volume")) {
      volumeLocked = false;
      volumeImage = null;
      return Response.json({ ok: true });
    }
    if (url.includes("/api/Series/volume?"))
      return failVolumeRead
        ? Response.json(
            { error: "Volume identity unavailable" },
            { status: 403 }
          )
        : Response.json({
            id: 71,
            seriesId: 7,
            name: "1",
            createdUtc: "2020-01-01T00:00:00Z",
            coverImage: volumeImage,
            coverImageLocked: volumeLocked,
            chapters: [
              {
                id: 701,
                files: [{ id: 7001, filePath: "/fixture/Series7/Volume1.cbz" }],
              },
            ],
          });
    if (url.includes("/api/Image/volume-cover"))
      return volumeImage
        ? new Response(
            Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6XxkAAAAASUVORK5CYII=",
              "base64"
            ),
            { headers: { "content-type": "image/png" } }
          )
        : new Response(null, { status: 404 });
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
    // Each original cover is downloaded once before its reset, not re-downloaded to verify it.
    const downloadsBefore = (image: string, upload: string) =>
      requests
        .slice(
          0,
          requests.findIndex((request) => request.url.endsWith(upload))
        )
        .filter((request) => request.url.includes(image)).length;
    assert.equal(
      downloadsBefore("/api/Image/series-cover", "/api/Upload/series"),
      1
    );
    assert.equal(
      downloadsBefore("/api/Image/volume-cover", "/api/Upload/volume"),
      1
    );

    const history = getDb()
      .select()
      .from(schema.syncHistory)
      .where(eq(schema.syncHistory.kavitaSeriesId, 7))
      .all();
    assert.equal(history.at(-1)?.action, "unmatched");
  });

  it("a missing required volume backup blocks metadata and series-cover cleanup before any write", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    stubKavita(requests, true);
    getDb()
      .insert(schema.seriesMatches)
      .values({
        kavitaSeriesId: 7,
        status: "matched",
        providerId: "mangadex",
        providerSeriesId: "md-volume-failure",
        metadataJson: JSON.stringify({
          providerId: "mangadex",
          providerSeriesId: "md-volume-failure",
          title: "Provider title",
          summary: "Provider summary",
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
          pushed: ["summary"],
          coverUpdated: true,
          volumeCoversUpdated: 1,
          volumeCoverIds: [71],
        }),
      })
      .run();
    try {
      const response = await api.request("/series/7/match", {
        method: "DELETE",
      });
      assert.equal(response.status, 502);
      assert.deepEqual(
        requests.filter((request) => request.init?.method === "POST"),
        []
      );
      assert.equal(
        getDb()
          .select()
          .from(schema.seriesMatches)
          .where(eq(schema.seriesMatches.kavitaSeriesId, 7))
          .get()!.providerSeriesId,
        "md-volume-failure"
      );
    } finally {
      getDb()
        .delete(schema.seriesMatches)
        .where(eq(schema.seriesMatches.kavitaSeriesId, 7))
        .run();
    }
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

  it("uploads the first page unlocked when Kavita's refresh leaves no cover", async () => {
    const kavita = coverKavita({
      folderPath: seriesFolder("First page after unmatch"),
      regenerates: false,
    });
    matchWithAppliedCover(kavita.seriesId);

    const res = await unmatchSeries(kavita.seriesId);

    assert.deepEqual(await readJson(res), {
      ok: true,
      removed: true,
      coverRepair: { status: "repaired", path: "first-page" },
    });
    assert.deepEqual(posts(kavita), [
      "/api/Upload/series",
      "/api/Series/scan",
      "/api/Series/refresh-metadata",
      "/api/Upload/series",
    ]);
    assert.deepEqual(kavita.cover, {
      token: `upload${kavita.seriesId}.png`,
      image: firstPage,
      locked: false,
    });
    assert.deepEqual(await historyOrigins(kavita.seriesId), [
      "cover-first-page",
      "unmatch",
    ]);
  });

  it("leaves a protected cover neither reset nor repaired", async () => {
    const kavita = coverKavita({
      folderPath: seriesFolder("Protected unmatch"),
      regenerates: true,
    });
    matchWithAppliedCover(kavita.seriesId);
    const protect = await api.request(
      `/series/${kavita.seriesId}/field-locks`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lockedFields: ["cover"], expectedRevision: 0 }),
      }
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
