import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import type { Job } from "../src/jobs/queue.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-delete-series-"));
process.env.HTOSHO_DATA_DIR = dataDir;

// Dynamic imports are required because the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb } = await import("../src/db/index.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { runJob } = await import("../src/jobs/executor.js");
const { lookupLibraryMatches, findKnownLibraryDuplicateKeys } =
  await import("../src/services/galleryDuplicates.js");
const { KavitaClient } = await import("../src/kavita/client.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings, setKavitaConnection } =
  await import("../src/services/settings.js");

initDb();
setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  setDownloaderSettings(DEFAULT_DOWNLOADER);
});

const LIBRARY_ROOT = path.join(dataDir, "Library");
const SECONDARY_ROOT = path.join(dataDir, "Secondary library");

function makeSeriesFolder(
  name: string,
  archiveCount: number,
  root = LIBRARY_ROOT
): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (let n = 1; n <= archiveCount; n++) {
    fs.writeFileSync(
      path.join(dir, `Chapter ${n}.cbz`),
      buildZip([{ name: "001.jpg", data: Buffer.from(`image-${n}`) }])
    );
  }
  return dir;
}

function makeJob(seriesId: number): Job {
  return {
    id: 1,
    type: "delete-series",
    payload: { seriesId },
    status: "running",
    progressCurrent: 0,
    progressTotal: 0,
    result: null,
    errorMessage: null,
    createdAt: "",
    startedAt: "",
    finishedAt: null,
    dismissedAt: null,
  };
}

function fakeKavita(
  series: { id: number; libraryId: number; name: string; folderPath: string },
  folders = [LIBRARY_ROOT]
) {
  const requests: string[] = [];
  const fetchMock = (async (input: unknown) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("/api/Library/libraries")) {
      return Response.json([
        {
          id: series.libraryId,
          name: "Library",
          folders,
          type: 0,
        },
      ]);
    }
    if (url.includes(`/api/Series/${series.id}`)) {
      return Response.json(series);
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
  return { requests, fetchMock };
}

test("delete-series removes the selected series in the secondary root and rescans the library", async () => {
  const namesake = makeSeriesFolder("Promeia", 1);
  const dir = makeSeriesFolder("Promeia", 3, SECONDARY_ROOT);
  const { requests, fetchMock } = fakeKavita(
    { id: 5, libraryId: 7, name: "Promeia", folderPath: dir },
    [LIBRARY_ROOT, SECONDARY_ROOT]
  );
  globalThis.fetch = fetchMock;

  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: SECONDARY_ROOT,
  });
  const file = path.join(dir, "Chapter 1.cbz");
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          "<ComicInfo><Title>Promeia</Title><Artist>Sample</Artist></ComicInfo>"
        ),
      },
    ])
  );
  const items = [
    {
      source: "nhentai",
      galleryId: "5",
      title: "Promeia",
      artists: ["Sample"],
    },
  ];
  assert.equal(
    (await lookupLibraryMatches(items)).reports[0].matches[0].path,
    file
  );
  const result = await runJob(makeJob(5), () => {});
  assert.deepEqual(await findKnownLibraryDuplicateKeys(items), new Set());
  assert.deepEqual((await lookupLibraryMatches(items)).reports[0].matches, []);
  assert.deepEqual(result, { deleted: 3 });
  assert.equal(fs.existsSync(dir), false, "the series folder is gone");
  assert.ok(fs.existsSync(path.join(namesake, "Chapter 1.cbz")));
  assert.ok(
    requests.some((u) => u.includes("/api/Library/scan?libraryId=7")),
    "a library rescan is requested so Kavita drops the series"
  );
});

test("delete-series accepts an explicitly mapped directory with no CBZ archives", async () => {
  const seriesName = "Mapped title";
  const remoteRoot = path.join(dataDir, "Kavita mount");
  const localRoot = path.join(dataDir, "H-Tosho mount");
  const dir = makeSeriesFolder(seriesName, 0, localRoot);
  const namesake = makeSeriesFolder(seriesName, 1);
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    libraryPathMappings: [{ kavitaPath: remoteRoot, localPath: localRoot }],
  });
  const { requests, fetchMock } = fakeKavita(
    {
      id: 10,
      libraryId: 7,
      name: seriesName,
      folderPath: path.join(remoteRoot, seriesName),
    },
    [LIBRARY_ROOT, remoteRoot]
  );
  globalThis.fetch = fetchMock;

  assert.deepEqual(await runJob(makeJob(10), () => {}), { deleted: 0 });
  assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(path.join(namesake, "Chapter 1.cbz")));
  assert.ok(requests.some((u) => u.includes("/api/Library/scan?libraryId=7")));
});

test("delete-series leaves guessed folders intact and directs the user to mappings", async () => {
  const downloadRoot = path.join(dataDir, "Downloads");
  const namesake = makeSeriesFolder("Guessed title", 1, SECONDARY_ROOT);
  const download = makeSeriesFolder("Guessed title", 1, downloadRoot);
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: downloadRoot,
  });
  const { requests, fetchMock } = fakeKavita(
    {
      id: 8,
      libraryId: 7,
      name: "Guessed title",
      folderPath: path.join(SECONDARY_ROOT, "Nested", "Guessed title"),
    },
    [LIBRARY_ROOT, SECONDARY_ROOT]
  );
  globalThis.fetch = fetchMock;

  await assert.rejects(
    runJob(makeJob(8), () => {}),
    {
      message:
        /Library Path Mapping.*Settings → Kavita → Kavita library folders/,
    }
  );
  assert.ok(fs.existsSync(path.join(namesake, "Chapter 1.cbz")));
  assert.ok(fs.existsSync(path.join(download, "Chapter 1.cbz")));
  assert.ok(!requests.some((u) => u.includes("/api/Library/scan")));
});

test("delete-series reports an unavailable specific mapping without trying other folders", async () => {
  const seriesName = "Unavailable mapping";
  const direct = makeSeriesFolder(seriesName, 1, SECONDARY_ROOT);
  const localRoot = path.join(dataDir, "Mapped parent");
  const broader = makeSeriesFolder(seriesName, 1, localRoot);
  const missingMount = path.join(dataDir, "Missing mount");
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    libraryPathMappings: [
      { kavitaPath: SECONDARY_ROOT, localPath: localRoot },
      { kavitaPath: direct, localPath: missingMount },
    ],
  });
  const { requests, fetchMock } = fakeKavita(
    { id: 9, libraryId: 7, name: seriesName, folderPath: direct },
    [LIBRARY_ROOT, SECONDARY_ROOT]
  );
  globalThis.fetch = fetchMock;

  await assert.rejects(
    runJob(makeJob(9), () => {}),
    (error: Error) => {
      assert.match(error.message, /mapped folder.*unavailable/i);
      assert.ok(error.message.includes(missingMount));
      assert.match(error.message, /check that.*mounted/i);
      return true;
    }
  );
  assert.ok(fs.existsSync(path.join(direct, "Chapter 1.cbz")));
  assert.ok(fs.existsSync(path.join(broader, "Chapter 1.cbz")));
  assert.ok(!requests.some((u) => u.includes("/api/Library/scan")));
});

test("delete-series refuses to delete a library root", async () => {
  fs.mkdirSync(LIBRARY_ROOT, { recursive: true });
  const keeper = path.join(LIBRARY_ROOT, "keep.cbz");
  fs.writeFileSync(
    keeper,
    buildZip([{ name: "001.jpg", data: Buffer.from("x") }])
  );
  const { requests, fetchMock } = fakeKavita({
    id: 6,
    libraryId: 7,
    name: "RootSeries",
    folderPath: LIBRARY_ROOT,
  });
  globalThis.fetch = fetchMock;

  await assert.rejects(
    runJob(makeJob(6), () => {}),
    /not strictly inside a known library root/
  );
  assert.ok(fs.existsSync(keeper), "library contents survive the refusal");
  assert.equal(
    requests.some((u) => u.includes("/api/Library/scan")),
    false,
    "no rescan after a refusal"
  );
});

test("delete-series reports an unreachable folder with the shared unavailability message", async () => {
  fs.mkdirSync(LIBRARY_ROOT, { recursive: true });
  const folderPath = path.join(LIBRARY_ROOT, "Does-Not-Exist");
  const { fetchMock } = fakeKavita({
    id: 7,
    libraryId: 7,
    name: "Ghost",
    folderPath,
  });
  globalThis.fetch = fetchMock;

  await assert.rejects(
    runJob(makeJob(7), () => {}),
    {
      message: `H-Tosho cannot access this series' folder. Kavita folder: ${folderPath}. Mount Kavita's library folder at the same path or add a Library Path Mapping in Settings → Kavita → Kavita library folders.`,
    }
  );
});

test(
  "delete-series deletes a series whose Kavita folder differs from the disk only in letter case",
  {
    skip: process.platform !== "win32" && "Windows paths are case-insensitive",
  },
  async () => {
    const dir = makeSeriesFolder("Case Series", 2);
    const { requests, fetchMock } = fakeKavita({
      id: 11,
      libraryId: 7,
      name: "Case Series",
      folderPath: path.join(LIBRARY_ROOT.toUpperCase(), "CASE SERIES"),
    });
    globalThis.fetch = fetchMock;

    assert.deepEqual(await runJob(makeJob(11), () => {}), { deleted: 2 });
    assert.equal(fs.existsSync(dir), false, "the series folder is gone");
    assert.ok(fs.existsSync(LIBRARY_ROOT), "the library root survives");
    assert.ok(
      requests.some((u) => u.includes("/api/Library/scan?libraryId=7"))
    );
  }
);

test("delete-series trusts the library folders Kavita reports at delete time, not a list cached moments earlier", async () => {
  const dir = makeSeriesFolder("Moved out", 2, SECONDARY_ROOT);
  const series = { id: 12, libraryId: 7, name: "Moved out", folderPath: dir };
  globalThis.fetch = fakeKavita(series, [
    LIBRARY_ROOT,
    SECONDARY_ROOT,
  ]).fetchMock;
  await new KavitaClient("https://kavita.example", "secret").getLibraries();
  // The secondary folder is then removed from the library in Kavita.
  globalThis.fetch = fakeKavita(series, [LIBRARY_ROOT]).fetchMock;

  await assert.rejects(runJob(makeJob(12), () => {}));
  assert.ok(fs.existsSync(path.join(dir, "Chapter 1.cbz")));
});
