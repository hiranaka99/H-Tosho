import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-series-folders-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { initDb } = await import("../src/db/index.js");
initDb();
const { buildZip } = await import("../src/downloader/zip.js");
const { listSeriesArchives, resolveSeriesArchives } =
  await import("../src/services/seriesFiles.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings } =
  await import("../src/services/settings.js");

const MOUNT_ADVICE =
  "Mount Kavita's library folder at the same path or add a Library Path Mapping in Settings → Kavita → Kavita library folders.";

function cbz(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buildZip([]));
  return file;
}

describe("a series folder only the shared download directory holds", () => {
  // Kavita sees the library at a path this machine does not have, and no
  // Library Path Mapping applies; the series was downloaded into the shared
  // download directory under its own folder names.
  const downloads = path.join(dataDir, "only-discovery", "downloads");
  const discovered = path.join(downloads, "Artist", "Work");
  const chapter = cbz(path.join(discovered, "Chapter 1.cbz"));
  const libraries = [
    { id: 3, path: "/kavita/Doujins", paths: ["/kavita/Doujins"] },
  ];
  const series = { libraryId: 3, folderPath: "/kavita/Doujins/Artist/Work" };
  const settings = { ...DEFAULT_DOWNLOADER, downloadDirectory: downloads };

  it("is refused to a change, with the mount advice", async () => {
    setDownloaderSettings(settings);
    const archives = await resolveSeriesArchives(libraries, series, "root");
    assert.deepEqual(archives, { dir: null, reason: MOUNT_ADVICE, files: [] });
  });

  it("is discovered for a listing, with its archives", async () => {
    setDownloaderSettings(settings);
    const archives = await listSeriesArchives(libraries, series, "root");
    assert.equal(archives.dir, discovered);
    assert.equal(archives.reason, null);
    assert.deepEqual(archives.files, [chapter]);
  });
});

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
      reason: `The mapped folder "${seriesDir}" is unavailable. Check that the mapped library folder is mounted and accessible in H-Tosho.`,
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
