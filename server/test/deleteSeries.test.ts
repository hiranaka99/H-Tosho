import { writeCbz } from "./helpers/archives.js";
import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import type { Job } from "../src/jobs/queue.js";

const { initDb } = await import("../src/db/index.js");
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
    writeCbz(path.join(dir, `Chapter ${n}.cbz`), {
      pages: [{ name: "001.jpg", data: Buffer.from(`image-${n}`) }],
    });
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
    [LIBRARY_ROOT, SECONDARY_ROOT],
    onDisk(dir)
  );
  globalThis.fetch = fetchMock;

  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: SECONDARY_ROOT,
  });
  const file = path.join(dir, "Chapter 1.cbz");
  writeCbz(file, {
    comicInfo:
      "<ComicInfo><Title>Promeia</Title><Artist>Sample</Artist></ComicInfo>",
    pages: [],
  });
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
  writeCbz(keeper);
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
    const { requests, fetchMock } = fakeKavita(
      {
        id: 11,
        libraryId: 7,
        name: "Case Series",
        folderPath: path.join(LIBRARY_ROOT.toUpperCase(), "CASE SERIES"),
      },
      [LIBRARY_ROOT],
      () => onDisk(dir)().map((file) => file.toUpperCase())
    );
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

async function reply(route: string): Promise<unknown> {
  const response = await api.request(route);
  assert.equal(response.status, 200);
  return response.json();
}

/** What the "Delete files" dialog is told about a series. */
const planned = (seriesId: number) => reply(`/cbz/series/${seriesId}/deletion`);

/** What the "Delete one file" picker is offered for a series. */
const offered = async (seriesId: number) =>
  (await reply(`/cbz/series/${seriesId}/deletable-archives`)) as {
    dir: string | null;
    reason: string | null;
    files: { path: string; name: string }[];
    unlisted: number;
    onlyFile: boolean;
  };

const makeArchive = (file: string) => {
  writeCbz(file);
  return file;
};

/** Every file under `dir`, as paths inside it with forward slashes. */
const filesIn = (dir: string) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      forwardSlashes(
        path.relative(dir, path.join(entry.parentPath, entry.name))
      )
    )
    .toSorted();

test("delete-series leaves the other series' files in a folder several series share", async () => {
  const dir = path.join(LIBRARY_ROOT, "Shared artist");
  const own = [
    path.join(dir, "Work A", "Chapter 1.cbz"),
    path.join(dir, "Work A", "Extras", "Chapter 2.cbz"),
    path.join(dir, "Work A special.cbz"),
    path.join(dir, "Collected", "Work A.cbz"),
  ].map(makeArchive);
  makeArchive(path.join(dir, "Work B", "Chapter 1.cbz"));
  makeArchive(path.join(dir, "Collected", "Work B.cbz"));
  // Series in formats the archive listing leaves out, and one nested deeper than it looks.
  fs.writeFileSync(path.join(dir, "Work C.epub"), "book");
  fs.mkdirSync(path.join(dir, "Work D"));
  fs.writeFileSync(path.join(dir, "Work D", "001.jpg"), "page");
  makeArchive(path.join(dir, "1", "2", "3", "4", "Work E.cbz"));
  fs.mkdirSync(path.join(dir, "Empty"));
  // A cover goes with the only series in its folder, and stays where several are.
  for (const name of ["cover.jpg", "Work A/cover.jpg", "Work B/cover.jpg"])
    fs.writeFileSync(path.join(dir, name), "x");
  const { requests, fetchMock } = fakeKavita(
    { id: 40, libraryId: 7, name: "Work A", folderPath: dir },
    [LIBRARY_ROOT],
    () => own.map(forwardSlashes)
  );
  globalThis.fetch = fetchMock;

  assert.deepEqual(await planned(40), {
    dir,
    reason: null,
    own: 4,
    sideFiles: 1,
    unlisted: 7,
    wholeFolder: false,
  });

  const logs: string[] = [];
  assert.deepEqual(
    await runJob(makeJob(40), (_level, message) => logs.push(message)),
    { deleted: 5 }
  );
  assert.deepEqual(filesIn(dir), [
    "1/2/3/4/Work E.cbz",
    "Collected/Work B.cbz",
    "Work B/Chapter 1.cbz",
    "Work B/cover.jpg",
    "Work C.epub",
    "Work D/001.jpg",
    "cover.jpg",
  ]);
  assert.ok(!fs.existsSync(path.join(dir, "Work A")), "emptied folders go");
  assert.ok(fs.existsSync(path.join(dir, "Empty")), "others stay");
  assert.ok(logs.some((message) => /7 other files .* stay/.test(message)));
  assert.ok(requests.some((u) => u.includes("/api/Library/scan?libraryId=7")));
});

test("delete-series removes a folder of its own with its covers, metadata and system files", async () => {
  const dir = path.join(LIBRARY_ROOT, "One series");
  const own = [
    path.join(dir, "Chapter 1.cbz"),
    path.join(dir, "Volume 2", "a", "b", "c", "Chapter 2.cbz"),
  ].map(makeArchive);
  for (const name of [
    "cover.jpg",
    "Volume 2/Folder.PNG",
    "ComicInfo.xml",
    "series.json",
    ".DS_Store",
    "Thumbs.db",
    "._Chapter 1.cbz",
    "@eaDir/Chapter 1.cbz/SYNOPHOTO_THUMB_M.jpg",
  ]) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x");
  }
  globalThis.fetch = fakeKavita(
    { id: 41, libraryId: 7, name: "One series", folderPath: dir },
    [LIBRARY_ROOT],
    () => own
  ).fetchMock;

  assert.deepEqual(await planned(41), {
    dir,
    reason: null,
    own: 2,
    sideFiles: 8,
    unlisted: 0,
    wholeFolder: true,
  });
  assert.deepEqual(await runJob(makeJob(41), () => {}), { deleted: 10 });
  assert.equal(fs.existsSync(dir), false);
});

test("delete-series refuses when Kavita's files cannot be told apart from the rest", async () => {
  const dir = makeSeriesFolder("Unidentified", 2);
  const series = {
    id: 42,
    libraryId: 7,
    name: "Unidentified",
    folderPath: dir,
  };
  for (const recorded of [
    [],
    // Kavita's file paths lead somewhere else than its folder path.
    [path.join(dataDir, "Not mounted", "Chapter 1.cbz")],
    // Renamed since Kavita's last scan.
    [path.join(dir, "Old name.cbz")],
  ]) {
    const { requests, fetchMock } = fakeKavita(
      series,
      [LIBRARY_ROOT],
      () => recorded
    );
    globalThis.fetch = fetchMock;
    let reason = "";
    await assert.rejects(
      runJob(makeJob(42), () => {}),
      (error: Error) => {
        reason = error.message;
        return /does not list any file .* this series/.test(reason);
      }
    );
    assert.deepEqual(await planned(42), { dir: null, reason });
    assert.deepEqual(filesIn(dir), ["Chapter 1.cbz", "Chapter 2.cbz"]);
    assert.ok(!requests.some((u) => u.includes("/scan")));
  }
  // Kavita does not answer for the series' files.
  globalThis.fetch = fakeKavita(series, [LIBRARY_ROOT], () => null).fetchMock;
  await assert.rejects(runJob(makeJob(42), () => {}));
  assert.deepEqual(filesIn(dir), ["Chapter 1.cbz", "Chapter 2.cbz"]);
});

test("delete-series refuses when only covers and metadata are left and none is Kavita's", async () => {
  const dir = path.join(LIBRARY_ROOT, "Only a cover");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "cover.jpg"), "x");
  globalThis.fetch = fakeKavita({
    id: 46,
    libraryId: 7,
    name: "Only a cover",
    folderPath: dir,
  }).fetchMock;
  await assert.rejects(
    runJob(makeJob(46), () => {}),
    /does not list any file/
  );
  assert.deepEqual(filesIn(dir), ["cover.jpg"]);
});

test("delete-series keeps a file that arrived after the dialog opened", async () => {
  const dir = makeSeriesFolder("Late arrival", 2);
  const recorded = onDisk(dir)();
  globalThis.fetch = fakeKavita(
    { id: 43, libraryId: 7, name: "Late arrival", folderPath: dir },
    [LIBRARY_ROOT],
    () => recorded
  ).fetchMock;
  assert.deepEqual(await planned(43), {
    dir,
    reason: null,
    own: 2,
    sideFiles: 0,
    unlisted: 0,
    wholeFolder: true,
  });

  makeArchive(path.join(dir, "Not scanned yet.cbz"));
  assert.deepEqual(await runJob(makeJob(43), () => {}), { deleted: 2 });
  assert.deepEqual(filesIn(dir), ["Not scanned yet.cbz"]);
});

test("delete-series tells the series' files apart through a Library Path Mapping", async () => {
  const remoteRoot = "/kavita/shared";
  const localRoot = path.join(dataDir, "Mapped shared");
  const dir = path.join(localRoot, "Artist");
  makeArchive(path.join(dir, "Work A", "Chapter 1.cbz"));
  makeArchive(path.join(dir, "Work B", "Chapter 1.cbz"));
  const mapping = { kavitaPath: remoteRoot, localPath: localRoot };
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    libraryPathMappings: [
      mapping,
      // Work A's files, but not its folder, are mapped elsewhere.
      {
        kavitaPath: `${remoteRoot}/Artist/Work A`,
        localPath: path.join(dataDir, "Elsewhere mapped"),
      },
    ],
  });
  globalThis.fetch = fakeKavita(
    {
      id: 44,
      libraryId: 7,
      name: "Work A",
      folderPath: `${remoteRoot}/Artist`,
    },
    [remoteRoot],
    () => [`${remoteRoot}/Artist/Work A/Chapter 1.cbz`]
  ).fetchMock;
  await assert.rejects(
    runJob(makeJob(44), () => {}),
    /does not list any file/
  );
  assert.equal(filesIn(dir).length, 2);

  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    libraryPathMappings: [mapping],
  });
  assert.deepEqual(await runJob(makeJob(44), () => {}), { deleted: 1 });
  assert.deepEqual(filesIn(dir), ["Work B/Chapter 1.cbz"]);
});

const mapOnce = (localPath: string) =>
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    libraryPathMappings: [{ kavitaPath: "/kavita/once", localPath }],
  });

test("delete-series reads the Library Path Mappings once", async () => {
  const localRoot = path.join(dataDir, "Mapped once");
  const dir = path.join(localRoot, "Artist");
  makeArchive(path.join(dir, "Work A.cbz"));
  makeArchive(path.join(dir, "Work B.cbz"));
  mapOnce(localRoot);
  globalThis.fetch = fakeKavita(
    {
      id: 47,
      libraryId: 7,
      name: "Work A",
      folderPath: "/kavita/once/Artist",
    },
    ["/kavita/once"],
    () => {
      // Saved while the deletion is already on its way.
      mapOnce(path.join(dataDir, "Other mount"));
      return ["/kavita/once/Artist/Work A.cbz"];
    }
  ).fetchMock;
  assert.deepEqual(await runJob(makeJob(47), () => {}), { deleted: 1 });
  assert.deepEqual(filesIn(dir), ["Work B.cbz"]);
});

test("delete-series removes a linked series folder without deleting what it links to", async () => {
  const real = makeSeriesFolder("Linked target", 1);
  const link = path.join(LIBRARY_ROOT, "Linked series");
  fs.symlinkSync(real, link, "junction");
  globalThis.fetch = fakeKavita(
    { id: 45, libraryId: 7, name: "Linked series", folderPath: link },
    [LIBRARY_ROOT],
    onDisk(link)
  ).fetchMock;
  await runJob(makeJob(45), () => {});
  assert.ok(!fs.existsSync(link));
  assert.deepEqual(filesIn(real), ["Chapter 1.cbz"]);
});

test("delete-archive removes only the chosen file and rescans the series", async () => {
  const dir = makeSeriesFolder("One file", 3);
  const file = path.join(dir, "Chapter 2.cbz");
  writeCbz(file, {
    comicInfo:
      "<ComicInfo><Title>One file</Title><Artist>Sample</Artist></ComicInfo>",
    pages: [],
  });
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
    [remote],
    () => [path.join(remote, "Guessed", "Chapter 1.cbz")]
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
  writeCbz(loose);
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

test("delete-series reports not found only on 404/204 and preserves auth/server errors", async () => {
  globalThis.fetch = (async () =>
    new Response(null, { status: 404 })) as typeof fetch;
  await assert.rejects(
    runJob(makeJob(99), () => {}),
    /Kavita series 99 not found/
  );

  for (const status of [401, 500]) {
    globalThis.fetch = (async () =>
      new Response("upstream error", { status })) as typeof fetch;
    await assert.rejects(
      runJob(makeJob(99), () => {}),
      (error: Error) => {
        assert.match(error.message, new RegExp(`HTTP ${status}`));
        assert.doesNotMatch(error.message, /Kavita series 99 not found/);
        return true;
      }
    );
  }
});
