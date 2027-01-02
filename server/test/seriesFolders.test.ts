import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

const { initDb } = await import("../src/db/index.js");
initDb();
const { buildZip } = await import("./helpers/zip.js");
const { listOwnSeriesArchives, resolveSeriesArchives } =
  await import("../src/services/seriesFiles.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings } =
  await import("../src/services/settings.js");

/** What Kavita records in each series folder below, as paths inside it. */
const RECORDED = [
  "1.cbz",
  "Genre/Series B/1.cbz",
  "Series A/1.cbz",
  "Series B/1.cbz",
  "Series C/1.cbz",
  "Solo/1.cbz",
  "Chapter.cbz",
  "Volume A/Part 1/Disc 1/a.cbz",
  "Volume B/Part 2/b.CBZ",
];

/** List a series Kavita records every archive of, in Kavita's own paths. */
async function listSeriesArchives(
  ...[libraries, series, depth]: Parameters<typeof resolveSeriesArchives>
) {
  const client = {
    getChaptersBySeries: async () => [
      {
        id: 1,
        files: RECORDED.map((name) => ({
          filePath: `${series.folderPath}/${name}`,
        })),
      },
    ],
  };
  const { unlisted, ...archives } = await listOwnSeriesArchives(
    client,
    libraries,
    { id: 1, ...series },
    depth
  );
  assert.deepEqual(unlisted, []);
  return archives;
}

/** The one unavailability message every caller reports. */
const unreachable = (folderPath: string | null) =>
  `H-Tosho cannot access this series' folder. Kavita folder: ${folderPath ?? "(not reported)"}.`;
const mountAdvice = (folderPath: string | null) =>
  `${unreachable(folderPath)} Mount Kavita's library folder at the same path or add a Library Path Mapping in Settings → Kavita → Kavita library folders.`;
const mappedUnavailable = (folderPath: string, mapped: string) =>
  `${unreachable(folderPath)} The mapped folder "${mapped}" is unavailable. Check that the mapped library folder is mounted and accessible in H-Tosho.`;

function cbz(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buildZip([]));
  return file;
}

describe("a series folder under a Library Path Mapping", () => {
  const local = path.join(dataDir, "mapped", "Manga");
  const seriesDir = path.join(local, "Series");
  const chapter = cbz(path.join(seriesDir, "Chapter 1.cbz"));
  const volume = cbz(path.join(seriesDir, "Volume 2", "Chapter 2.cbz"));
  const libraries = [
    { id: 4, path: "/kavita/Manga", paths: ["/kavita/Manga"] },
  ];
  const series = { libraryId: 4, folderPath: "/kavita/Manga/Series" };
  const settings = {
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: "",
    libraryPathMappings: [{ kavitaPath: "/kavita/Manga", localPath: local }],
  };

  it("is changed in the mapped folder, with every archive in it", async () => {
    setDownloaderSettings(settings);
    const archives = await resolveSeriesArchives(
      libraries,
      series,
      "recursive"
    );
    assert.equal(archives.dir, seriesDir);
    assert.deepEqual(archives.files, [chapter, volume]);
  });

  it("is listed at the top level without a volume H-Tosho cannot read", async (t) => {
    setDownloaderSettings(settings);
    denyDirectoryRead(t, path.dirname(volume));
    const archives = await resolveSeriesArchives(libraries, series, "root");
    assert.equal(archives.dir, seriesDir);
    assert.deepEqual(archives.files, [chapter]);
  });

  it("is unavailable recursively while a volume cannot be read", async (t) => {
    setDownloaderSettings(settings);
    denyDirectoryRead(t, path.dirname(volume));
    const archives = await resolveSeriesArchives(
      libraries,
      series,
      "recursive"
    );
    assert.deepEqual(archives, {
      dir: null,
      reason: mappedUnavailable(series.folderPath, seriesDir),
      files: [],
    });
  });
});

it("lists nested volumes in order through depth three with at most four concurrent directory reads", async (t) => {
  const folder = path.join(dataDir, "Nested volumes");
  const deep = cbz(path.join(folder, "Volume A", "Part 1", "Disc 1", "a.cbz"));
  const nested = cbz(path.join(folder, "Volume B", "Part 2", "b.CBZ"));
  const chapter = cbz(path.join(folder, "Chapter.cbz"));
  cbz(path.join(path.dirname(deep), "Extras", "Outside the depth limit.cbz"));
  for (const name of ["Volume C", "Volume D", "Volume E", "Volume F"])
    fs.mkdirSync(path.join(folder, name), { recursive: true });
  use("");

  let reading = 0;
  let peak = 0;
  const readdir = fs.promises.readdir;
  t.mock.method(
    fs.promises,
    "readdir",
    async (...args: Parameters<typeof readdir>) => {
      peak = Math.max(peak, ++reading);
      try {
        await setImmediate();
        return await readdir(...args);
      } finally {
        reading--;
      }
    }
  );

  const listing = await listSeriesArchives(
    library(dataDir),
    { libraryId: 1, folderPath: folder },
    "root"
  );
  assert.equal(listing.dir, folder);
  assert.deepEqual(listing.files, [chapter, deep, nested]);
  assert.equal(peak, 4);
});

/** One Kavita library, id 1, with a single folder. */
const library = (root: string) => [{ id: 1, path: root, paths: [root] }];

/** The shared download directory and Library Path Mappings in effect. */
function use(
  downloadDirectory: string,
  libraryPathMappings: { kavitaPath: string; localPath: string }[] = []
) {
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory,
    libraryPathMappings,
  });
}

describe("resolving a series folder through both entries", () => {
  const base = path.join(dataDir, "resolve");
  // The shared download directory, standing in for the container mount
  // (/mnt/downloads) that Kavita sees under another name.
  const downloads = path.join(base, "downloads");
  const downloadsA = cbz(path.join(downloads, "Series A", "1.cbz"));
  // A bare name match that a deeper trailing match must win over.
  cbz(path.join(downloads, "Series B", "1.cbz"));
  const genreB = cbz(path.join(downloads, "Genre", "Series B", "1.cbz"));
  // A library folder this machine sees at Kavita's own path.
  const nativeLib = path.join(base, "media", "Doujins");
  const seriesC = cbz(path.join(nativeLib, "Series C", "1.cbz"));
  const solo = cbz(path.join(nativeLib, "Solo", "1.cbz"));
  // A download directory named like a library Kavita sees elsewhere.
  const zMount = path.join(base, "Z", "Doujins");
  const zMountA = cbz(path.join(zMount, "Series A", "1.cbz"));

  const entries = [
    ["a change", resolveSeriesArchives],
    ["a listing", listSeriesArchives],
  ] as const;
  for (const [intent, entry] of entries) {
    it(`finds Kavita's own folder when this machine has it, for ${intent}`, async () => {
      use(downloads);
      const archives = await entry(
        library(nativeLib),
        { libraryId: 1, folderPath: path.join(nativeLib, "Series C") },
        "root"
      );
      assert.equal(archives.dir, path.join(nativeLib, "Series C"));
      assert.deepEqual(archives.files, [seriesC]);
    });

    it(`finds a series stored at the library root, for ${intent}`, async () => {
      use(downloads);
      const archives = await entry(
        library(nativeLib),
        { libraryId: 1, folderPath: nativeLib },
        "recursive"
      );
      assert.equal(archives.dir, nativeLib);
      assert.deepEqual(archives.files, [seriesC, solo]);
    });

    it(`uses an explicit mapping over a download folder holding the same series, for ${intent}`, async () => {
      use(zMount, [{ kavitaPath: "/kavita/Manga", localPath: downloads }]);
      const archives = await entry(
        library("/kavita/Manga"),
        { libraryId: 1, folderPath: "/kavita/Manga/Series A" },
        "root"
      );
      assert.equal(archives.dir, path.join(downloads, "Series A"));
      assert.deepEqual(archives.files, [downloadsA]);
    });

    it(`bridges the case Kavita reports on a Windows path to a mapping, for ${intent}`, async () => {
      use("", [{ kavitaPath: "Z:\\Manga", localPath: downloads }]);
      const archives = await entry(
        library("Z:\\Manga"),
        { libraryId: 1, folderPath: "z:\\MANGA\\Genre\\Series B" },
        "root"
      );
      assert.equal(archives.dir, path.join(downloads, "Genre", "Series B"));
      assert.deepEqual(archives.files, [genreB]);
    });

    it(
      `bridges the case Kavita reports to the case on a Windows disk, for ${intent}`,
      { skip: process.platform !== "win32" && "case-insensitive disks only" },
      async () => {
        use("");
        const reported = path.join(nativeLib, "Series C").toLowerCase();
        const archives = await entry(
          library(nativeLib.toUpperCase()),
          { libraryId: 1, folderPath: reported },
          "root"
        );
        assert.ok(archives.dir);
        assert.equal(path.relative(path.dirname(seriesC), archives.dir), "");
        assert.deepEqual(
          archives.files.map((file) => path.relative(seriesC, file)),
          [""]
        );
      }
    );

    it(`lets the most specific mapping win, for ${intent}`, async () => {
      use("", [
        { kavitaPath: "Z:\\Manga", localPath: zMount },
        {
          kavitaPath: "Z:\\Manga\\Genre",
          localPath: path.join(downloads, "Genre"),
        },
      ]);
      const archives = await entry(
        library("Z:\\Manga"),
        { libraryId: 1, folderPath: "Z:\\Manga\\Genre\\Series B" },
        "root"
      );
      assert.equal(archives.dir, path.join(downloads, "Genre", "Series B"));
      assert.deepEqual(archives.files, [genreB]);
    });

    it(`lets the most specific mapping win whatever their order, for ${intent}`, async () => {
      use("", [
        {
          kavitaPath: "/kavita/Manga/Genre",
          localPath: path.join(downloads, "Genre"),
        },
        { kavitaPath: "/kavita/Manga", localPath: zMount },
      ]);
      const archives = await entry(
        library("/kavita/Manga"),
        { libraryId: 1, folderPath: "/kavita/Manga/Genre/Series B" },
        "root"
      );
      assert.equal(archives.dir, path.join(downloads, "Genre", "Series B"));
    });

    it(`maps a series at a mapped library root, for ${intent}`, async () => {
      use("", [{ kavitaPath: "/kavita/Manga", localPath: downloads }]);
      const archives = await entry(
        library("/kavita/Manga"),
        { libraryId: 1, folderPath: "/kavita/Manga" },
        "root"
      );
      assert.equal(archives.dir, downloads);
    });

    it(`does not fall back to a download folder when a mapped mount is missing, for ${intent}`, async () => {
      const missing = path.join(base, "missing-mount");
      use(downloads, [{ kavitaPath: "/kavita/Manga", localPath: missing }]);
      const archives = await entry(
        library("/kavita/Manga"),
        { libraryId: 1, folderPath: "/kavita/Manga/Series A" },
        "root"
      );
      const mapped = path.join(missing, "Series A");
      assert.deepEqual(archives, {
        dir: null,
        reason: mappedUnavailable("/kavita/Manga/Series A", mapped),
        files: [],
      });
    });

    it(`does not fall back to a download folder when a mapped folder cannot be read, for ${intent}`, async (t) => {
      const mapped = path.join(zMount, "Series A");
      use(downloads, [{ kavitaPath: "/kavita/Manga", localPath: zMount }]);
      denyDirectoryRead(t, mapped);
      const archives = await entry(
        library("/kavita/Manga"),
        { libraryId: 1, folderPath: "/kavita/Manga/Series A" },
        "root"
      );
      assert.deepEqual(archives, {
        dir: null,
        reason: mappedUnavailable("/kavita/Manga/Series A", mapped),
        files: [],
      });
    });

    // Each folder a traversal aims at exists, through Kavita's own path, a
    // mapping or the download directory, so only the rejection stops it.
    const local = path.join(base, "local");
    fs.mkdirSync(local, { recursive: true });
    for (const [libraryPath, folderPath] of [
      [local, `${local}/../media/Doujins/Series C`],
      ["/kavita/Manga", "/kavita/Manga/../../media/Doujins/Series C"],
      ["/kavita/Manga", "/kavita/Manga/./Series A"],
      ["Z:\\Manga", "Z:\\Manga\\..\\media\\Doujins\\Series C"],
    ])
      it(`rejects the traversal in ${folderPath.replace(base, "<fixture>")}, for ${intent}`, async () => {
        use(downloads, [
          { kavitaPath: "/kavita/Manga", localPath: path.join(local, "x") },
          { kavitaPath: "Z:\\Manga", localPath: local },
        ]);
        const archives = await entry(
          library(libraryPath),
          { libraryId: 1, folderPath },
          "root"
        );
        assert.deepEqual(archives, {
          dir: null,
          reason: mountAdvice(folderPath),
          files: [],
        });
      });

    it(`does not map a folder that only shares a mapping's name prefix, for ${intent}`, async () => {
      use("", [{ kavitaPath: "/kavita/Manga", localPath: downloads }]);
      const archives = await entry(
        library("/kavita/Manga-extra"),
        { libraryId: 1, folderPath: "/kavita/Manga-extra/Series A" },
        "root"
      );
      assert.deepEqual(archives, {
        dir: null,
        reason: mountAdvice("/kavita/Manga-extra/Series A"),
        files: [],
      });
    });

    it(`reports a series without a folder as unavailable, for ${intent}`, async () => {
      use(downloads);
      const archives = await entry(
        library(nativeLib),
        { libraryId: 1, folderPath: null },
        "root"
      );
      assert.deepEqual(archives, {
        dir: null,
        reason: mountAdvice(null),
        files: [],
      });
    });
  }

  // Discovery: Kavita's folder is not on this machine and no mapping applies.
  const discoveries: {
    name: string;
    downloadDirectory: string;
    libraryPath: string;
    folderPath: string;
    found: string | null;
    files?: string[];
  }[] = [
    {
      name: "matches a download directory named like the library",
      downloadDirectory: zMount,
      libraryPath: path.join(base, "remote", "Doujins"),
      folderPath: `${base}/remote/Doujins/Series A`,
      found: path.join(zMount, "Series A"),
      files: [zMountA],
    },
    {
      name: "finds the series folder under a differently named mount",
      downloadDirectory: downloads,
      libraryPath: "/kavita/Doujins",
      folderPath: "/kavita/Doujins/Series A",
      found: path.join(downloads, "Series A"),
      files: [downloadsA],
    },
    {
      name: "prefers deeper trailing segments over a bare name match",
      downloadDirectory: downloads,
      libraryPath: "/kavita/Doujins",
      folderPath: "/kavita/Doujins/Genre/Series B",
      found: path.join(downloads, "Genre", "Series B"),
      files: [genreB],
    },
    {
      name: "recovers a stale Kavita subpath from the segments that remain",
      downloadDirectory: "",
      libraryPath: nativeLib,
      folderPath: `${nativeLib}/Old/Solo`,
      found: path.join(nativeLib, "Solo"),
      files: [solo],
    },
    {
      name: "finds nothing when no folder holds the series",
      downloadDirectory: downloads,
      libraryPath: "/kavita/Doujins",
      folderPath: "/kavita/Doujins/Ghost Series",
      found: null,
    },
  ];
  for (const d of discoveries) {
    it(`${d.name}, for a listing only`, async () => {
      use(d.downloadDirectory);
      const libraries = library(d.libraryPath);
      const series = { libraryId: 1, folderPath: d.folderPath };
      const listed = await listSeriesArchives(libraries, series, "root");
      assert.equal(listed.dir, d.found);
      if (d.files) {
        assert.equal(listed.reason, null);
        assert.deepEqual(listed.files, d.files);
      }
      const changed = await resolveSeriesArchives(libraries, series, "root");
      assert.deepEqual(changed, {
        dir: null,
        reason: mountAdvice(d.folderPath),
        files: [],
      });
    });
  }

  it("finds nothing for a listing when Kavita names no library for the series", async () => {
    use(downloads);
    const archives = await listSeriesArchives(
      library("/kavita/Doujins"),
      { libraryId: 2, folderPath: "/kavita/Doujins/Series A" },
      "root"
    );
    assert.deepEqual(archives, {
      dir: null,
      reason: mountAdvice("/kavita/Doujins/Series A"),
      files: [],
    });
  });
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

describe("a series in a library's second folder", () => {
  const first = path.join(dataDir, "library-second-folder", "first");
  const second = path.join(dataDir, "library-second-folder", "second");
  const seriesDir = path.join(second, "Shared title");
  fs.mkdirSync(first, { recursive: true });
  fs.mkdirSync(seriesDir, { recursive: true });
  fs.writeFileSync(path.join(seriesDir, "Chapter 1.cbz"), buildZip([]));
  /** The Kavita libraries the caller already holds. */
  const libraries = [
    {
      id: 7,
      name: "Manga",
      mediaFormat: "manga" as const,
      path: first,
      paths: [first, second],
    },
  ];
  const series = { id: 1, libraryId: 7, folderPath: seriesDir };
  const list = () => {
    setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: "" });
    return listOwnSeriesArchives(
      {
        getChaptersBySeries: async () => [
          {
            id: 1,
            files: [{ filePath: path.join(seriesDir, "Chapter 1.cbz") }],
          },
        ],
      },
      libraries,
      series,
      "root"
    );
  };

  it("is found where Kavita says it is", async () => {
    const { dir, files } = await list();
    assert.equal(dir, seriesDir);
    assert.deepEqual(files, [path.join(seriesDir, "Chapter 1.cbz")]);
  });

  it("is not confused with a same-named series in the first folder", async () => {
    const namesake = path.join(first, "Shared title");
    fs.mkdirSync(namesake, { recursive: true });
    fs.writeFileSync(path.join(namesake, "Other series.cbz"), buildZip([]));
    const { dir, files } = await list();
    assert.equal(dir, seriesDir);
    assert.deepEqual(files, [path.join(seriesDir, "Chapter 1.cbz")]);
  });
});
