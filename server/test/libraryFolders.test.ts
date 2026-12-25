import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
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
const { buildZip } = await import("../src/downloader/zip.js");
const downloads = path.join(dataDir, "downloads");
const manga = path.join(dataDir, "manga");
const mappings = [
  { kavitaPath: "/kavita/Doujins", localPath: downloads },
  { kavitaPath: "/kavita/Manga", localPath: manga },
];
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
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
  for (const dir of [downloads, manga]) fs.mkdirSync(dir, { recursive: true });
  const { roots } = await readJson(await api.request("/cbz/roots"));
  assert.deepEqual(new Set(roots), new Set([downloads, manga]));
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
    // The same drive root in different letter case.
    [
      { kavitaPath: "Z:\\", localPath: downloads },
      { kavitaPath: "z:\\", localPath: manga },
    ],
    // A dot segment behind surrounding whitespace.
    ...[" /kavita/Manga/.. ", "/kavita/. ", " ./kavita"].map((kavitaPath) => [
      { kavitaPath, localPath: manga },
    ]),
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

test("loads stored settings holding a same-drive-root pair with only the first mapping and every other setting intact", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const stored = {
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: downloads,
    format: "folder" as const,
    maxConcurrentDownloads: 3,
    nhentaiBannedTags: ["kept"],
    libraryPathMappings: [
      { kavitaPath: "Z:\\", localPath: downloads },
      { kavitaPath: "/kavita/Manga", localPath: manga },
      { kavitaPath: "z:\\", localPath: path.join(dataDir, "ignored") },
    ],
  };
  // The store holds what an earlier release accepted; loading re-validates it.
  setDownloaderSettings(stored);
  assert.deepEqual(await readJson(await api.request("/settings/downloader")), {
    ...stored,
    libraryPathMappings: [
      { kavitaPath: "Z:\\", localPath: downloads },
      { kavitaPath: "/kavita/Manga", localPath: manga },
    ],
  });
  // The dropped mapping is named, so its disappearance can be explained.
  const warnings = warn.mock.calls.map((call) => call.arguments.join(" "));
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]?.includes("z:\\"));
  assert.ok(warnings[0]?.includes(path.join(dataDir, "ignored")));
});

test("archive listing discovers readable volumes under the secondary root's shared path", async (t) => {
  const primary = path.join(dataDir, "kavita", "Primary");
  const secondary = path.join(dataDir, "kavita", "Secondary");
  const relative = path.join("Author", "Shared Series");
  const target = path.join(downloads, relative);
  const namesake = path.join(downloads, "Secondary", relative);
  const unavailableVolume = path.join(target, "Unavailable volume");
  for (const dir of [unavailableVolume, namesake])
    fs.mkdirSync(dir, { recursive: true });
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
  serveSeriesFolders([primary, secondary], path.join(secondary, relative), [
    "Chapter.cbz",
  ]);
  denyDirectoryRead(t, unavailableVolume);

  const response = await api.request("/cbz/series/1");
  assert.equal(response.status, 200);
  assert.deepEqual(await readJson(response), {
    seriesId: 1,
    name: "Series",
    dir: target,
    reason: null,
    files: [chapter],
    unlisted: [],
    chapterNumbers: { [chapter]: "7" },
  });
});

test("the lightweight archive listing keeps the folder and sorted files without opening the archives", async (t) => {
  const folder = path.join(manga, "Lightweight listing");
  const first = path.join(folder, "Chapter 1.cbz");
  const second = path.join(folder, "Volume 2", "Chapter 2.cbz");
  fs.mkdirSync(path.dirname(second), { recursive: true });
  for (const [file, number] of [
    [second, "2"],
    [first, "1"],
  ]) {
    fs.writeFileSync(
      file,
      buildZip([
        {
          name: "ComicInfo.xml",
          data: Buffer.from(
            `<ComicInfo><Number>${number}</Number></ComicInfo>`
          ),
        },
      ])
    );
  }
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    libraryPathMappings: mappings,
  });
  serveSeriesFolders(["/kavita/Manga"], "/kavita/Manga/Lightweight listing", [
    "Chapter 1.cbz",
    "Volume 2/Chapter 2.cbz",
  ]);
  const open = t.mock.method(fs.promises, "open");

  const lightweight = await api.request("/cbz/series/1?chapters=false");
  assert.equal(lightweight.status, 200);
  const listing = {
    seriesId: 1,
    name: "Series",
    dir: folder,
    reason: null,
    files: [first, second],
    unlisted: [],
  };
  assert.deepEqual(await readJson(lightweight), {
    ...listing,
    chapterNumbers: {},
  });
  assert.equal(open.mock.callCount(), 0);

  const full = await api.request("/cbz/series/1");
  assert.equal(full.status, 200);
  assert.deepEqual(await readJson(full), {
    ...listing,
    chapterNumbers: { [first]: "1", [second]: "2" },
  });
});

test("a listing keeps to the series' own archives in a folder several series share, mapped or discovered", async () => {
  const relative = "Shared artist";
  for (const [root, libraryPathMappings, kavitaRoot] of [
    [manga, mappings, "/kavita/Manga"],
    // No mapping applies: the folder is found in the download directory.
    [downloads, [], "/elsewhere/Manga"],
  ] as const) {
    const folder = path.join(root, relative);
    const own = path.join(folder, "Work A", "Chapter 1.cbz");
    const other = path.join(folder, "Work B", "Chapter 1.cbz");
    for (const [file, number] of [
      [own, "1"],
      [other, "2"],
    ]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        buildZip([
          {
            name: "ComicInfo.xml",
            data: Buffer.from(
              `<ComicInfo><Number>${number}</Number></ComicInfo>`
            ),
          },
        ])
      );
    }
    setDownloaderSettings({
      ...DEFAULT_DOWNLOADER,
      downloadDirectory: downloads,
      libraryPathMappings: [...libraryPathMappings],
    });
    serveSeriesFolders([kavitaRoot], `${kavitaRoot}/${relative}`, [
      "Work A/Chapter 1.cbz",
    ]);
    assert.deepEqual(await readJson(await api.request("/cbz/series/1")), {
      seriesId: 1,
      name: "Series",
      dir: folder,
      reason: null,
      files: [own],
      unlisted: [other],
      chapterNumbers: { [own]: "1", [other]: "2" },
    });

    serveSeriesFolders([kavitaRoot], `${kavitaRoot}/${relative}`);
    const unidentified = await readJson(await api.request("/cbz/series/1"));
    assert.equal(unidentified.dir, null);
    assert.deepEqual(unidentified.files, []);
    assert.match(unidentified.reason, /does not list any file .* this series/);
  }
});

test("the preview listing includes the same pages as the image list for the first sorted archive", async () => {
  const folder = path.join(manga, "Preview listing");
  const first = path.join(folder, "Chapter 1.cbz");
  const second = path.join(folder, "Chapter 10.cbz");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(second, "Unreadable archive");
  fs.writeFileSync(
    first,
    buildZip([
      { name: "pages/10.jpg", data: Buffer.from("image ten") },
      { name: "readme.txt", data: Buffer.from("not a page") },
      { name: "pages/2.png", data: Buffer.from("image two") },
    ])
  );
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    libraryPathMappings: mappings,
  });
  serveSeriesFolders(["/kavita/Manga"], "/kavita/Manga/Preview listing", [
    "Chapter 1.cbz",
    "Chapter 10.cbz",
  ]);

  const response = await api.request(
    "/cbz/series/1?chapters=false&includeFirstImages=true"
  );
  assert.equal(response.status, 200);
  const imagesResponse = await api.request(
    `/cbz/images?path=${encodeURIComponent(first)}`
  );
  assert.equal(imagesResponse.status, 200);
  const { images } = await readJson(imagesResponse);
  assert.deepEqual(images, ["pages/2.png", "pages/10.jpg"]);
  assert.deepEqual(await readJson(response), {
    seriesId: 1,
    name: "Series",
    dir: folder,
    reason: null,
    files: [first, second],
    unlisted: [],
    chapterNumbers: {},
    firstImages: images,
  });
});

test("the preview listing keeps folder details when the first archive is unreadable or absent", async () => {
  const folder = path.join(manga, "Unavailable preview pages");
  const first = path.join(folder, "Chapter 1.cbz");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(first, "Unreadable archive");
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    libraryPathMappings: mappings,
  });
  serveSeriesFolders(
    ["/kavita/Manga"],
    "/kavita/Manga/Unavailable preview pages",
    ["Chapter 1.cbz"]
  );

  const previewUrl = "/cbz/series/1?chapters=false&includeFirstImages=true";
  const unreadable = await api.request(previewUrl);
  assert.equal(unreadable.status, 200);
  const listing = {
    seriesId: 1,
    name: "Series",
    dir: folder,
    reason: null,
    unlisted: [],
    chapterNumbers: {},
    firstImages: null,
  };
  assert.deepEqual(await readJson(unreadable), { ...listing, files: [first] });

  fs.unlinkSync(first);
  const empty = await api.request(previewUrl);
  assert.equal(empty.status, 200);
  assert.deepEqual(await readJson(empty), { ...listing, files: [] });
});

test("archive listing matches Windows roots regardless of case and keeps POSIX roots case-sensitive", async () => {
  const shared = path.join(dataDir, "shared-case");
  const relative = "Author/Case Series";
  const target = path.join(shared, relative);
  const namesake = path.join(shared, "secondary", relative);
  for (const dir of [target, namesake]) fs.mkdirSync(dir, { recursive: true });
  const chapter = path.join(target, "Chapter.cbz");
  const other = path.join(namesake, "Other archive.cbz");
  for (const file of [chapter, other])
    fs.writeFileSync(
      file,
      buildZip([{ name: "page.jpg", data: Buffer.from("image") }])
    );
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: shared });

  const remoteName = path.basename(dataDir);
  for (const { primary, expected } of [
    { primary: path.win32.join("Z:\\", remoteName), expected: chapter },
    { primary: "/" + remoteName, expected: other },
  ]) {
    serveSeriesFolders(
      [primary, `${primary}/Secondary/`],
      `${primary}/secondary/${relative}`,
      ["Chapter.cbz", "Other archive.cbz"]
    );
    const response = await api.request("/cbz/series/1");
    assert.equal(response.status, 200);
    assert.deepEqual((await readJson(response)).files, [expected]);
  }
});

function denyDirectoryRead(t: TestContext, deniedFolder: string): void {
  const readdir = fs.promises.readdir;
  t.mock.method(
    fs.promises,
    "readdir",
    async (...args: Parameters<typeof readdir>) => {
      const [dir] = args;
      if (dir === deniedFolder)
        throw Object.assign(new Error("Permission denied"), {
          code: "EACCES",
          syscall: "scandir",
          path: dir,
        });
      return readdir(...args);
    }
  );
}

function serveSeriesFolders(
  folders: string[],
  folderPath: string,
  /** The files Kavita records for the series, as paths inside `folderPath`. */
  recorded: string[] = []
): void {
  // A known installation ID: without one, every Task asks Kavita for it and waits
  // through the retries, because this mock does not answer that request.
  setKavitaConnection({
    baseUrl: "https://kavita.test",
    apiKey: "test-key",
    installId: "test-install",
  });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/Library/libraries"))
      return Response.json([{ id: 2, name: "Manga", type: 0, folders }]);
    if (url.endsWith("/Series/1"))
      return Response.json({ id: 1, libraryId: 2, name: "Series", folderPath });
    if (url.includes("/Search/chapters-by-series"))
      return Response.json(
        recorded.map((name, index) => ({
          id: index + 1,
          files: [{ filePath: `${folderPath}/${name}` }],
        }))
      );
    throw new Error(`Unexpected request: ${url}`);
  };
}
