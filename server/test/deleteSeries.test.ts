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
const { parseJobCommand } = await import("../src/contracts/jobs.js");
const { api } = await import("../src/routes/api/archives.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
const { lookupLibraryMatches, findOwnedWorkKeys } =
  await import("../src/services/galleryDuplicates.js");
const { KavitaClient } = await import("../src/kavita/client.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings, setKavitaConnection } =
  await import("../src/services/settings.js");

initDb();
setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
Object.assign(kavitaScanTiming, { pollMs: 5, graceMs: 40, settleMs: 1 });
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

function makeJob(seriesId: number, file?: string): Job {
  return {
    id: 1,
    type: file === undefined ? "delete-series" : "delete-archive",
    payload: { seriesId, ...(file === undefined ? {} : { path: file }) },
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
  folders = [LIBRARY_ROOT],
  /** The files Kavita records, read on every request; null once it dropped the series. */
  recorded: () => string[] | null = () => []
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
    if (url.includes("/api/Search/chapters-by-series")) {
      const files = recorded();
      return files
        ? Response.json(
            files.map((filePath, i) => ({ id: i + 1, files: [{ filePath }] }))
          )
        : new Response(null, { status: 401 });
    }
    if (/task/i.test(url)) return Response.json(false);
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
  assert.deepEqual(await findOwnedWorkKeys(items), new Set());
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

/** The .cbz files on disk under `dir`, as Kavita records them once it has scanned. */
const onDisk = (dir: string) => () =>
  fs.readdirSync(dir).map((name) => path.join(dir, name));

const forwardSlashes = (value: string) => value.replaceAll("\\", "/");

/** What the picker is offered for a series. */
async function offered(seriesId: number, query = "") {
  const response = await api.request(
    `/cbz/series/${seriesId}/deletion${query}`
  );
  assert.equal(response.status, 200);
  return (await response.json()) as {
    dir: string | null;
    reason: string | null;
    files: { path: string; name: string }[];
    unlisted: number;
    onlyFile: boolean;
  };
}

test("delete-archive removes only the chosen file and rescans the series", async () => {
  const dir = makeSeriesFolder("One file", 3);
  const file = path.join(dir, "Chapter 2.cbz");
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          "<ComicInfo><Title>One file</Title><Artist>Sample</Artist></ComicInfo>"
        ),
      },
    ])
  );
  const { requests, fetchMock } = fakeKavita(
    { id: 20, libraryId: 7, name: "One file", folderPath: dir },
    [LIBRARY_ROOT],
    onDisk(dir)
  );
  globalThis.fetch = fetchMock;
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: LIBRARY_ROOT,
  });
  const items = [
    {
      source: "nhentai",
      galleryId: "20",
      title: "One file",
      artists: ["Sample"],
    },
  ];
  assert.equal(
    (await lookupLibraryMatches(items)).reports[0].matches[0].path,
    file
  );

  assert.deepEqual(await runJob(makeJob(20, file), () => {}), { deleted: 1 });
  assert.deepEqual(fs.readdirSync(dir).toSorted(), [
    "Chapter 1.cbz",
    "Chapter 3.cbz",
  ]);
  assert.deepEqual((await lookupLibraryMatches(items)).reports[0].matches, []);
  assert.ok(requests.some((u) => u.includes("/api/Series/scan")));
  assert.ok(!requests.some((u) => u.includes("/api/Library/scan")));
});

test("delete-archive keeps to the series' own files in a folder several series share", async () => {
  const dir = makeSeriesFolder("Artist", 2);
  const own = path.join(dir, "Chapter 1.cbz");
  const other = path.join(dir, "Chapter 2.cbz");
  const { requests, fetchMock } = fakeKavita(
    { id: 21, libraryId: 7, name: "Work A", folderPath: dir },
    [LIBRARY_ROOT],
    () => [own].filter((file) => fs.existsSync(file))
  );
  globalThis.fetch = fetchMock;

  const picker = await offered(21);
  assert.deepEqual(picker.files, [{ path: own, name: "Chapter 1.cbz" }]);
  assert.equal(picker.unlisted, 1);
  assert.equal(picker.onlyFile, true);
  await assert.rejects(
    runJob(makeJob(21, other), () => {}),
    /not listed under this series/
  );
  assert.ok(!requests.some((u) => u.includes("/scan")));

  assert.deepEqual(await runJob(makeJob(21, own), () => {}), { deleted: 1 });
  assert.deepEqual(fs.readdirSync(dir), ["Chapter 2.cbz"]);
  assert.ok(
    requests.some((u) => u.includes("/api/Library/scan?libraryId=7")),
    "the emptied series needs a library scan, whatever else the folder holds"
  );
});

test("delete-archive settles when Kavita no longer answers for the emptied series", async () => {
  const dir = makeSeriesFolder("Last file", 1);
  const file = path.join(dir, "Chapter 1.cbz");
  globalThis.fetch = fakeKavita(
    { id: 22, libraryId: 7, name: "Last file", folderPath: dir },
    [LIBRARY_ROOT],
    () => (fs.existsSync(file) ? [file] : null)
  ).fetchMock;

  assert.deepEqual(await runJob(makeJob(22, file), () => {}), { deleted: 1 });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("delete-archive waits for Kavita's scan, and says so when Kavita still lists the file", async () => {
  const dir = makeSeriesFolder("Slow scan", 2);
  const files = onDisk(dir)();
  let reads = 0;
  const series = {
    id: 23,
    libraryId: 7,
    name: "Slow scan",
    folderPath: dir,
  };
  globalThis.fetch = fakeKavita(series, [LIBRARY_ROOT], () =>
    // Read once before the deletion, then until the scan has caught up.
    ++reads > 3 ? onDisk(dir)() : files
  ).fetchMock;
  // Long enough that only Kavita dropping the file can end the wait.
  const { graceMs } = kavitaScanTiming;
  kavitaScanTiming.graceMs = 30_000;
  try {
    assert.deepEqual(await runJob(makeJob(23, files[0]), () => {}), {
      deleted: 1,
    });
  } finally {
    kavitaScanTiming.graceMs = graceMs;
  }
  assert.ok(reads > 3);

  globalThis.fetch = fakeKavita(series, [LIBRARY_ROOT], () => files).fetchMock;
  assert.deepEqual(await runJob(makeJob(23, files[1]), () => {}), {
    deleted: 1,
    rescanPending: true,
  });
});

test("the only file is claimed only when nothing else Kavita records is left", async () => {
  const dir = makeSeriesFolder("Partial", 1);
  const own = path.join(dir, "Chapter 1.cbz");
  const series = { id: 24, libraryId: 7, name: "Partial", folderPath: dir };
  const epub = path.join(dir, "Volume 2.epub");
  fs.writeFileSync(epub, "book");
  for (const [other, onlyFile] of [
    [epub, false],
    // Deleted earlier; Kavita has not scanned since.
    [path.join(dir, "Chapter 9.cbz"), true],
    // In a library folder H-Tosho cannot check.
    [path.join(dataDir, "Not mounted", "Chapter 2.cbz"), false],
  ] as const) {
    globalThis.fetch = fakeKavita(series, [LIBRARY_ROOT], () => [
      own,
      other,
    ]).fetchMock;
    const picker = await offered(24);
    assert.equal(picker.onlyFile, onlyFile, other);
    assert.equal(picker.files.length, 1);
  }
});

test("the picker names files inside the series folder and offers only what the Task accepts", async () => {
  const dir = makeSeriesFolder("Nested", 0);
  const volume = makeSeriesFolder(path.join("Nested", "Vol 1"), 1);
  const file = path.join(volume, "Chapter 1.cbz");
  globalThis.fetch = fakeKavita(
    { id: 25, libraryId: 7, name: "Nested", folderPath: forwardSlashes(dir) },
    [LIBRARY_ROOT],
    () => [forwardSlashes(file)]
  ).fetchMock;
  assert.deepEqual((await offered(25)).files, [
    { path: file, name: path.join("Vol 1", "Chapter 1.cbz") },
  ]);
  assert.deepEqual((await offered(25, "?files=false")).files, []);

  // A folder the read-only listing would guess in the download directory.
  const downloads = path.join(dataDir, "Guess", "Manga");
  makeSeriesFolder("Guessed", 1, downloads);
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: downloads,
  });
  const remote = path.join(dataDir, "Elsewhere", "Manga");
  globalThis.fetch = fakeKavita(
    {
      id: 26,
      libraryId: 7,
      name: "Guessed",
      folderPath: path.join(remote, "Guessed"),
    },
    [remote]
  ).fetchMock;
  const listing = await api.request("/cbz/series/26?chapters=false");
  assert.equal(((await listing.json()) as { files: string[] }).files.length, 1);
  const guessed = await offered(26);
  assert.equal(guessed.dir, null);
  assert.match(guessed.reason ?? "", /Library Path Mapping/);
});

test("nothing is deleted from a library root or outside the library's folders", async () => {
  fs.mkdirSync(LIBRARY_ROOT, { recursive: true });
  const loose = path.join(LIBRARY_ROOT, "loose.cbz");
  fs.writeFileSync(
    loose,
    buildZip([{ name: "001.jpg", data: Buffer.from("x") }])
  );
  const dir = makeSeriesFolder("Outside", 1, SECONDARY_ROOT);
  const outside = path.join(dir, "Chapter 1.cbz");
  for (const [folderPath, file] of [
    [LIBRARY_ROOT, loose],
    [dir, outside],
  ]) {
    globalThis.fetch = fakeKavita(
      { id: 27, libraryId: 7, name: "Refused", folderPath },
      [LIBRARY_ROOT],
      () => [file]
    ).fetchMock;
    assert.equal((await offered(27)).dir, null);
    await assert.rejects(
      runJob(makeJob(27, file), () => {}),
      /not strictly inside a known library root/
    );
    assert.ok(fs.existsSync(file));
  }
});

test("delete-archive refuses files that are not the series' archives", async () => {
  const dir = makeSeriesFolder("Mine", 1);
  const other = path.join(makeSeriesFolder("Theirs", 1), "Chapter 1.cbz");
  const notes = path.join(dir, "notes.txt");
  fs.writeFileSync(notes, "keep");
  const { requests, fetchMock } = fakeKavita(
    { id: 28, libraryId: 7, name: "Mine", folderPath: dir },
    [LIBRARY_ROOT],
    onDisk(dir)
  );
  globalThis.fetch = fetchMock;

  for (const file of [
    other,
    notes,
    `${dir}/../Theirs/Chapter 1.cbz`,
    path.join(dir, "Chapter 9.cbz"),
  ])
    await assert.rejects(
      runJob(makeJob(28, file), () => {}),
      /not one of this series' archives/
    );
  assert.ok(fs.existsSync(other));
  assert.ok(fs.existsSync(notes));
  assert.ok(fs.existsSync(path.join(dir, "Chapter 1.cbz")));
  assert.ok(!requests.some((u) => u.includes("/scan")));
});

test("delete-archive needs a series and a path", () => {
  assert.throws(
    () => parseJobCommand("delete-archive", { path: "/library/a.cbz" }),
    /seriesId required/
  );
  assert.throws(
    () => parseJobCommand("delete-archive", { seriesId: 1 }),
    /path required/
  );
});
