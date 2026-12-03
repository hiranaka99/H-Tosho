import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import type { Job } from "../src/jobs/queue.js";
import { readJson } from "./helpers/json.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-library-folders-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { initDb } = await import("../src/db/index.js");
initDb();
const { api } = await import("../src/routes/api.js");
const {
  DEFAULT_DOWNLOADER,
  parseDownloaderSettings,
  setDownloaderSettings,
  setKavitaConnection,
} = await import("../src/services/settings.js");
const { runJob } = await import("../src/jobs/executor.js");
const { getProvider } = await import("../src/providers/registry.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { readComicInfo } = await import("../src/lib/cbz.js");
const { parseComicInfo } = await import("../src/downloader/comicinfo.js");
const downloads = path.join(dataDir, "downloads");
const manga = path.join(dataDir, "manga");
const mappings = [
  { kavitaPath: "/kavita/Doujins", localPath: downloads },
  { kavitaPath: "/kavita/Manga", localPath: manga },
];
const originalFetch = globalThis.fetch;
const provider = getProvider("anilist")!;
const originalMetadata = provider.getSeriesMetadata;
afterEach(() => {
  globalThis.fetch = originalFetch;
  provider.getSeriesMetadata = originalMetadata;
});

test("saves multiple mappings and preserves them when an older client saves downloader settings", async () => {
  const save = (body: unknown) =>
    api.request("/settings/downloader", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal(
    (
      await save({
        ...DEFAULT_DOWNLOADER,
        downloadDirectory: downloads,
        libraryPathMappings: mappings,
      })
    ).status,
    200
  );
  assert.deepEqual(
    (await readJson(await api.request("/settings/downloader")))
      .libraryPathMappings,
    mappings
  );
  const { libraryPathMappings: _ignored, ...legacy } = DEFAULT_DOWNLOADER;
  assert.equal(
    (await save({ ...legacy, downloadDirectory: downloads })).status,
    200
  );
  assert.deepEqual(
    (await readJson(await api.request("/settings/downloader")))
      .libraryPathMappings,
    mappings
  );
  const mapSave = (body: unknown) =>
    api.request("/settings/library-path-mappings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal(
    (
      await mapSave({
        libraryPathMappings: [
          { kavitaPath: "/kavita/Manga", localPath: manga },
        ],
      })
    ).status,
    200
  );
  assert.deepEqual(await readJson(await api.request("/settings/downloader")), {
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: downloads,
    libraryPathMappings: [{ kavitaPath: "/kavita/Manga", localPath: manga }],
  });
  assert.equal(
    (
      await mapSave({
        libraryPathMappings: [
          { kavitaPath: "/kavita/Manga", localPath: "relative" },
        ],
      })
    ).status,
    400
  );
  assert.equal((await mapSave({})).status, 400);
  assert.deepEqual(
    (await readJson(await api.request("/settings/downloader")))
      .libraryPathMappings,
    [{ kavitaPath: "/kavita/Manga", localPath: manga }]
  );
});

test("validates mapping paths and duplicate roots while accepting older configurations", () => {
  assert.deepEqual(
    parseDownloaderSettings(DEFAULT_DOWNLOADER)?.libraryPathMappings,
    []
  );
  for (const value of [
    null,
    {},
    [{ kavitaPath: "relative", localPath: manga }],
    [{ kavitaPath: "/media/Manga", localPath: "relative" }],
    [{ kavitaPath: "/media/../Manga", localPath: manga }],
    [mappings[0], { ...mappings[0], kavitaPath: "/kavita/Doujins/" }],
  ]) {
    assert.equal(
      parseDownloaderSettings({
        ...DEFAULT_DOWNLOADER,
        libraryPathMappings: value,
      }),
      null
    );
  }
});

test("archive listing discovers the secondary root's relative series path in the shared download directory", async () => {
  const primary = path.join(dataDir, "kavita", "Primary");
  const secondary = path.join(dataDir, "kavita", "Secondary");
  const relative = path.join("Author", "Shared Series");
  const target = path.join(downloads, relative);
  const namesake = path.join(downloads, "Secondary", relative);
  for (const dir of [target, namesake]) fs.mkdirSync(dir, { recursive: true });
  const chapter = path.join(target, "Chapter.cbz");
  fs.writeFileSync(
    chapter,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from("<ComicInfo><Number>7</Number></ComicInfo>"),
      },
    ])
  );
  fs.writeFileSync(
    path.join(namesake, "Other archive.cbz"),
    buildZip([{ name: "page.jpg", data: Buffer.from("image") }])
  );
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: downloads,
  });
  serveSeriesFolders([primary, secondary], path.join(secondary, relative));

  const response = await api.request("/cbz/series/1");
  assert.equal(response.status, 200);
  assert.deepEqual(await readJson(response), {
    seriesId: 1,
    name: "Series",
    dir: target,
    reason: null,
    files: [chapter],
    chapterNumbers: { [chapter]: "7" },
  });
});

test("archive listing reports an unavailable mapping instead of listing a shared-directory namesake", async () => {
  const remoteRoot = "/kavita/RemoteLibrary";
  const missingRoot = path.join(dataDir, "unmounted");
  const namesake = path.join(downloads, "Unavailable Series");
  fs.mkdirSync(namesake, { recursive: true });
  fs.writeFileSync(
    path.join(namesake, "Other archive.cbz"),
    buildZip([{ name: "page.jpg", data: Buffer.from("image") }])
  );
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: downloads,
    libraryPathMappings: [{ kavitaPath: remoteRoot, localPath: missingRoot }],
  });
  serveSeriesFolders([remoteRoot], `${remoteRoot}/Unavailable Series`);

  const response = await api.request("/cbz/series/1");
  assert.equal(response.status, 200);
  const listing = await readJson(response);
  assert.equal(listing.dir, null);
  assert.deepEqual(listing.files, []);
  assert.match(listing.reason, /mapped folder .* is unavailable/i);
  assert.ok(
    listing.reason.includes(path.join(missingRoot, "Unavailable Series"))
  );
  assert.match(listing.reason, /mounted and accessible/i);
});

function serveSeriesFolders(folders: string[], folderPath: string): void {
  setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "test-key" });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/Library/libraries"))
      return Response.json([{ id: 2, name: "Manga", type: 0, folders }]);
    if (url.endsWith("/Series/1"))
      return Response.json({ id: 1, libraryId: 2, name: "Series", folderPath });
    throw new Error(`Unexpected request: ${url}`);
  };
}

test("locates and renames mapped Manga archives without changing an identically named Doujin folder", async () => {
  const title = "Shared title";
  const mangaDir = path.join(manga, title);
  const doujinDir = path.join(downloads, title);
  for (const dir of [mangaDir, doujinDir]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "Chapter 1.cbz"),
      buildZip([
        {
          name: "ComicInfo.xml",
          data: Buffer.from(`<ComicInfo><Series>${title}</Series></ComicInfo>`),
        },
      ])
    );
  }
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: downloads,
  });
  assert.equal(
    (
      await api.request("/settings/library-path-mappings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ libraryPathMappings: mappings }),
      })
    ).status,
    200
  );
  setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "test-key" });
  let name = title;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/Library/libraries"))
      return Response.json([
        {
          id: 2,
          name: "Manga",
          type: 0,
          folders: ["/kavita/OtherRoot", "/kavita/Manga"],
        },
      ]);
    if (url.endsWith("/Series/1"))
      return Response.json({
        id: 1,
        libraryId: 2,
        name,
        folderPath: `/kavita/Manga/${title}`,
      });
    if (url.endsWith("/Series/update")) {
      name = JSON.parse(String(init?.body)).name;
      return Response.json({});
    }
    if (url.includes("/Series/metadata?"))
      return Response.json({ id: 1, seriesId: 1 });
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;
  provider.getSeriesMetadata = async () => ({
    providerId: "anilist",
    providerSeriesId: "1",
    title: "Accepted title",
    genres: [],
    tags: [],
    artists: [],
    writers: [],
  });
  const roots = await readJson(await api.request("/cbz/roots"));
  assert.deepEqual(new Set(roots.roots), new Set([downloads, manga]));
  const files = await readJson(await api.request("/cbz/series/1"));
  assert.equal(files.dir, mangaDir);
  assert.deepEqual(files.files, [path.join(mangaDir, "Chapter 1.cbz")]);
  const job: Job = {
    id: 999,
    type: "apply-series",
    payload: {
      seriesId: 1,
      providerId: "anilist",
      providerSeriesId: "1",
      cover: false,
    },
    status: "running",
    progressCurrent: 0,
    progressTotal: 1,
    result: null,
    errorMessage: null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    dismissedAt: null,
  };
  const result = await runJob(job, () => {});
  assert.equal(result.processed, 1);
  assert.equal(result.matched, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.titleFilesUpdated, 1);
  assert.equal(result.titleFilesVerified, 1);
  assert.equal(name, "Accepted title");
  assert.equal(
    parseComicInfo((await readComicInfo(path.join(mangaDir, "Chapter 1.cbz")))!)
      .fields.Series,
    "Accepted title"
  );
  assert.equal(
    parseComicInfo(
      (await readComicInfo(path.join(doujinDir, "Chapter 1.cbz")))!
    ).fields.Series,
    title
  );
});
