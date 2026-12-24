import fs from "node:fs";
import path from "node:path";
import { errnoCode } from "../contracts/guards.js";
import type { KavitaClient } from "../kavita/client.js";
import { createPathTranslator } from "../kavita/libraryPaths.js";
import type { KavitaLibrary, KavitaSeries } from "../kavita/types.js";
import { canonicalPathAsync, pathContains } from "../lib/paths.js";
import { resolveSeriesArchives } from "./seriesFiles.js";
import { getDownloaderSettings } from "./settings.js";

type SeriesInLibrary = Pick<KavitaSeries, "id" | "libraryId" | "folderPath">;
type LibraryFolders = Pick<KavitaLibrary, "id" | "path" | "paths">;

export type SeriesDeletionFolder =
  | {
      dir: string;
      reason: null;
      /** Every .cbz under the folder, whichever series it belongs to. */
      files: string[];
    }
  | { dir: null; reason: string };

/**
 * The folder a series' files may be deleted from, or why nothing may be. It is
 * the exact folder Kavita reports or a Library Path Mapping names, never a
 * guessed one, and it lies strictly inside a known library root: a series
 * whose folder is the root itself would put the whole library up for deletion.
 * Pass libraries read from Kavita now, not a list cached before a library lost
 * a folder. The pickers and the delete Tasks both ask here, so a picker never
 * offers what its Task then refuses.
 */
export async function resolveSeriesDeletion(
  libraries: readonly LibraryFolders[],
  series: SeriesInLibrary
): Promise<SeriesDeletionFolder> {
  const lib = libraries.find((entry) => entry.id === series.libraryId);
  // The folder and its trusted roots must come from one version of the
  // mappings. The resolver reads the settings itself, before its first await,
  // so no await may separate this read from the call below.
  const dl = getDownloaderSettings();
  const paths = createPathTranslator(() => dl.libraryPathMappings);
  const { dir, reason, files } = await resolveSeriesArchives(
    libraries,
    series,
    "root"
  );
  if (dir === null) return { dir, reason };
  // Compared as the filesystem spells them, so a folder Kavita reports in
  // other letter case is still found inside its root on Windows.
  const [realDir, ...trustedRoots] = await Promise.all(
    [
      dir,
      ...(lib?.paths ?? (lib?.path ? [lib.path] : [])).map(paths.toHost),
      ...paths.hostRoots(),
      ...(dl.downloadDirectory ? [path.resolve(dl.downloadDirectory)] : []),
    ].map((value) => canonicalPathAsync(value))
  );
  if (
    trustedRoots.includes(realDir) ||
    !trustedRoots.some((root) => pathContains(root, realDir))
  )
    return {
      dir: null,
      reason: `Refusing to delete ${dir}: it is not strictly inside a known library root`,
    };
  return { dir, reason: null, files };
}

/** One spelling per file: Kavita's separators and, on Windows, letter case vary. */
function fileKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** The host files Kavita records for a series, as `fileKey()` spells them. */
async function recordedFiles(
  client: Pick<KavitaClient, "getChaptersBySeries">,
  seriesId: number
): Promise<Set<string>> {
  const paths = createPathTranslator();
  const chapters = await client.getChaptersBySeries(seriesId);
  return new Set(
    chapters.flatMap((chapter) =>
      (chapter.files ?? []).flatMap(({ filePath }) =>
        filePath ? [fileKey(paths.toHost(filePath))] : []
      )
    )
  );
}

/** Whether Kavita still records `file` for the series. */
export async function kavitaRecordsFile(
  client: Pick<KavitaClient, "getChaptersBySeries">,
  seriesId: number,
  file: string
): Promise<boolean> {
  return (await recordedFiles(client, seriesId)).has(fileKey(file));
}

/** Only a clear "no such file" counts: an unreadable folder may still hold it. */
async function isGone(file: string): Promise<boolean> {
  try {
    await fs.promises.stat(file);
    return false;
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes(errnoCode(error) ?? "");
  }
}

export interface DeletableArchives {
  /** The series' own archives; `name` is the path inside the series folder. */
  files: { path: string; name: string }[];
  /** Archives in the folder that Kavita does not record for this series. */
  unlisted: number;
  /** Whether deleting the one archive in `files` leaves the series with none. */
  onlyFile: boolean;
}

/**
 * The archives in `folder` that belong to this series. Several series can
 * share a folder, such as an artist's, so being in it is not enough: Kavita
 * must record the file for the series.
 */
export async function deletableArchives(
  client: Pick<KavitaClient, "getChaptersBySeries">,
  seriesId: number,
  folder: { dir: string; files: readonly string[] }
): Promise<DeletableArchives> {
  const recorded = await recordedFiles(client, seriesId);
  const own = folder.files.filter((file) => recorded.has(fileKey(file)));
  let onlyFile = own.length === 1;
  if (onlyFile) {
    // Kavita can also record files in another library folder, in a subfolder
    // H-Tosho cannot read, in another format, or deleted since its last scan.
    const root = fileKey(folder.dir);
    const others = [...recorded].filter((key) => key !== fileKey(own[0]));
    const gone = await Promise.all(
      others.map(async (key) => pathContains(root, key) && (await isGone(key)))
    );
    onlyFile = gone.every(Boolean);
  }
  return {
    files: own.map((file) => ({
      path: file,
      name: path.relative(folder.dir, file),
    })),
    unlisted: folder.files.length - own.length,
    onlyFile,
  };
}
