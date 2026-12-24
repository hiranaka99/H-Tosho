import path from "node:path";
import type { KavitaClient } from "../kavita/client.js";
import type { KavitaLibrary } from "../kavita/types.js";
import { listCbzFilesAsync } from "../lib/cbz.js";
import { errMsg } from "../lib/errors.js";
import { isPathUnreachable } from "../lib/paths.js";
import {
  createPathTranslator,
  discoverSeriesHostDirectory,
  exactSeriesHostDirectory,
  libraryRootFor,
} from "../kavita/libraryPaths.js";
import { getDownloaderSettings } from "./settings.js";

/** The Kavita libraries a series is looked up in, as the caller holds them. */
export type SeriesLibraries = readonly Pick<
  KavitaLibrary,
  "id" | "path" | "paths"
>[];

type SeriesFolder = { folderPath?: string | null };
type UnavailableSeriesDirectory = { dir: null; reason: string };
type SeriesDirectory =
  | { dir: string; reason: null; mappedPath?: string }
  | UnavailableSeriesDirectory;

export type SeriesArchives = SeriesDirectory & {
  /** Its CBZ files in name order; empty when the folder cannot be reached. */
  files: string[];
};

/**
 * The one message every caller reports for a series folder H-Tosho cannot
 * reach: the folder Kavita names, then what to fix (the mapped mount, or a
 * missing mount or Library Path Mapping).
 */
function unavailableDirectory(
  series: SeriesFolder,
  mappedPath?: string
): UnavailableSeriesDirectory {
  const unreachable = `H-Tosho cannot access this series' folder. Kavita folder: ${series.folderPath ?? "(not reported)"}.`;
  return {
    dir: null,
    reason: mappedPath
      ? `${unreachable} The mapped folder "${mappedPath}" is unavailable. Check that the mapped library folder is mounted and accessible in H-Tosho.`
      : `${unreachable} Mount Kavita's library folder at the same path or add a Library Path Mapping in Settings → Kavita → Kavita library folders.`,
  };
}

/**
 * Which unreadable folders make a series unavailable. The scan reads the series
 * folder and up to 3 levels of subfolders either way. `root` requires only the
 * series folder to be readable and leaves out archives in unreadable
 * subfolders, so the readable ones stay visible. `recursive` requires every
 * subfolder to be readable, so a partly readable series is reported
 * unavailable rather than half listed.
 */
export type SeriesArchiveDepth = "root" | "recursive";

type SeriesToLocate = SeriesFolder & { libraryId: number };

/**
 * The folder H-Tosho may change for a Kavita series, with its CBZ files: the
 * exact folder Kavita reports, or the folder an explicit Library Path Mapping
 * names. It never guesses a folder under the library root or the shared
 * download directory, so a write cannot land on another series' folder.
 * `libraries` are the Kavita libraries the caller holds; a caller holding only
 * a client asks it with `getLibraries()`, which caches them per connection.
 */
export function resolveSeriesArchives(
  libraries: SeriesLibraries,
  series: SeriesToLocate,
  depth: SeriesArchiveDepth
): Promise<SeriesArchives> {
  return seriesArchives(libraries, series, depth, { discover: false });
}

/**
 * The folder H-Tosho lists for a Kavita series, with its CBZ files. Like
 * {@link resolveSeriesArchives}, but when no Library Path Mapping applies and
 * Kavita's folder is not on this machine, it discovers the series under the
 * library root or the shared download directory. For read-only callers.
 */
export function listSeriesArchives(
  libraries: SeriesLibraries,
  series: SeriesToLocate,
  depth: SeriesArchiveDepth
): Promise<SeriesArchives> {
  return seriesArchives(libraries, series, depth, { discover: true });
}

/** One spelling per file: Kavita's separators and, on Windows, letter case vary. */
export function fileKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** The host files Kavita records for a series, as `fileKey()` spells them. */
export async function recordedFiles(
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

/** Why none of the files in `dir` can be taken for the series' own. */
export const noRecordedFiles = (dir: string) =>
  `Kavita does not list any file in "${dir}" under this series. Scan the library in Kavita, check the Library Path Mapping in Settings → Kavita → Kavita library folders, then try again.`;

/**
 * {@link resolveSeriesArchives} without the archives Kavita does not record
 * for the series, which `unlisted` counts: Kavita reports the first folder
 * below the library root, so several series, such as an artist's, can share
 * one. A folder with archives of which none can be told to be the series' own
 * is unavailable, with the reason.
 */
export async function resolveOwnSeriesArchives(
  client: Pick<KavitaClient, "getLibraries" | "getChaptersBySeries">,
  series: SeriesToLocate & { id: number },
  depth: SeriesArchiveDepth
): Promise<SeriesArchives & { unlisted: number }> {
  const found = await resolveSeriesArchives(
    await client.getLibraries(),
    series,
    depth
  );
  if (found.dir === null || !found.files.length)
    return { ...found, unlisted: 0 };
  const unavailable = (reason: string) => ({
    dir: null,
    reason,
    files: [],
    unlisted: found.files.length,
  });
  let recorded: Set<string>;
  try {
    recorded = await recordedFiles(client, series.id);
  } catch (error) {
    return unavailable(
      `Kavita did not say which files in "${found.dir}" belong to this series: ${errMsg(error)}`
    );
  }
  const files = found.files.filter((file) => recorded.has(fileKey(file)));
  return files.length
    ? { ...found, files, unlisted: found.files.length - files.length }
    : unavailable(noRecordedFiles(found.dir));
}

type FoundFolder = { dir: string | null; mappedPath?: string };

/**
 * The one lookup policy: Kavita's own folder or a mapped one, final whenever
 * either applies. Only when neither does may a listing (`discover`) fall back
 * to a folder discovered under the library root or the shared download
 * directory; a change gets no folder.
 */
async function seriesFolder(
  libraries: SeriesLibraries,
  series: SeriesToLocate,
  { discover }: { discover: boolean }
): Promise<FoundFolder> {
  const dl = getDownloaderSettings();
  const exact = await exactSeriesHostDirectory(
    series.folderPath,
    dl.libraryPathMappings
  );
  switch (exact.kind) {
    case "mapped":
      return { dir: exact.dir, mappedPath: exact.dir };
    case "mapped-unavailable":
      return { dir: null, mappedPath: exact.mappedPath };
    case "kavita-path":
      return { dir: exact.dir };
    case "refused":
      return { dir: null };
    case "not-applicable":
      break;
  }
  const library = libraries.find((entry) => entry.id === series.libraryId);
  const libraryPath = libraryRootFor(library, series.folderPath);
  if (!discover || !libraryPath || !series.folderPath) return { dir: null };
  return {
    dir: await discoverSeriesHostDirectory(
      libraryPath,
      series.folderPath,
      dl.downloadDirectory ? [path.resolve(dl.downloadDirectory)] : []
    ),
  };
}

async function seriesArchives(
  libraries: SeriesLibraries,
  series: SeriesToLocate,
  depth: SeriesArchiveDepth,
  options: { discover: boolean }
): Promise<SeriesArchives> {
  const { dir, mappedPath } = await seriesFolder(libraries, series, options);
  if (dir === null)
    return { ...unavailableDirectory(series, mappedPath), files: [] };
  try {
    const files = await listCbzFilesAsync(dir, undefined, depth);
    return { dir, reason: null, mappedPath, files };
  } catch (error) {
    if (!isPathUnreachable(error)) throw error;
    return { ...unavailableDirectory(series, mappedPath), files: [] };
  }
}
