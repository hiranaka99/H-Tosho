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
  kavitaRelativePath,
  libraryRootFor,
  type LibraryPathMapping,
  type PathTranslator,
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
  | {
      dir: string;
      reason: null;
      mappedPath?: string;
      /** Translates by the mappings that located `dir`: use it for the whole operation. */
      paths: PathTranslator;
    }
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

/** One spelling per file: Kavita's separators and, on Windows, letter case vary. */
export function fileKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** The host files Kavita records for a series, as `fileKey()` spells them. */
export async function recordedFiles(
  client: Pick<KavitaClient, "getChaptersBySeries">,
  seriesId: number,
  paths: PathTranslator
): Promise<Set<string>> {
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

/** A series' own archives; `unlisted` are the others in its folder. */
export type OwnSeriesArchives = SeriesArchives & { unlisted: string[] };

type IdentifiedSeries = SeriesToLocate & { id: number };
type ChapterSource = Pick<KavitaClient, "getChaptersBySeries">;

/**
 * {@link resolveSeriesArchives}, keeping only the archives Kavita records for
 * the series: Kavita reports the first folder below the library root, so
 * several series, such as an artist's, can share one. A folder with archives
 * of which none can be told to be the series' own is unavailable, with the
 * reason.
 */
export async function resolveOwnSeriesArchives(
  client: ChapterSource,
  libraries: SeriesLibraries,
  series: IdentifiedSeries,
  depth: SeriesArchiveDepth
): Promise<OwnSeriesArchives> {
  return ownArchives(
    client,
    series,
    await resolveSeriesArchives(libraries, series, depth)
  );
}

/**
 * The series' own archives H-Tosho lists. Like {@link resolveOwnSeriesArchives},
 * but when no Library Path Mapping applies and Kavita's folder is not on this
 * machine, it discovers the series under the library root or the shared
 * download directory. For read-only callers.
 */
export async function listOwnSeriesArchives(
  client: ChapterSource,
  libraries: SeriesLibraries,
  series: IdentifiedSeries,
  depth: SeriesArchiveDepth
): Promise<OwnSeriesArchives> {
  return ownArchives(
    client,
    series,
    await seriesArchives(libraries, series, depth, { discover: true })
  );
}

async function ownArchives(
  client: ChapterSource,
  series: IdentifiedSeries,
  found: SeriesArchives
): Promise<OwnSeriesArchives> {
  if (found.dir === null || !found.files.length)
    return { ...found, unlisted: [] };
  const unavailable = (reason: string): OwnSeriesArchives => ({
    dir: null,
    reason,
    files: [],
    unlisted: found.files,
  });
  let recorded: Set<string>;
  try {
    recorded = await recordedFiles(client, series.id, found.paths);
  } catch (error) {
    return unavailable(
      `Kavita did not say which files in "${found.dir}" belong to this series: ${errMsg(error)}`
    );
  }
  const files: string[] = [];
  const unlisted: string[] = [];
  for (const file of found.files)
    (recorded.has(fileKey(file)) ? files : unlisted).push(file);
  return files.length
    ? { ...found, files, unlisted }
    : unavailable(noRecordedFiles(found.dir));
}

/**
 * Whether Kavita records `file`, a path on this machine, for the series, also
 * when its folder was discovered instead of mapped.
 */
export async function seriesOwnsFile(
  client: ChapterSource,
  libraries: SeriesLibraries,
  series: IdentifiedSeries,
  file: string
): Promise<boolean> {
  const { libraryPathMappings, downloadDirectory } = getDownloaderSettings();
  const paths = createPathTranslator(() => libraryPathMappings);
  const found = await seriesFolder(libraries, series, {
    discover: true,
    mappings: libraryPathMappings,
    downloadDirectory,
    paths,
  });
  return (await recordedFiles(client, series.id, found.paths)).has(
    fileKey(file)
  );
}

type FoundFolder = {
  dir: string | null;
  mappedPath?: string;
  paths: PathTranslator;
};

/** How to look a folder up, from one read of the settings. */
interface FolderLookup {
  discover: boolean;
  mappings: LibraryPathMapping[] | undefined;
  downloadDirectory: string | undefined;
  paths: PathTranslator;
}

/**
 * The one lookup policy: Kavita's own folder or a mapped one, final whenever
 * either applies. Only when neither does may a listing (`discover`) fall back
 * to a folder discovered under the library root or the shared download
 * directory; a change gets no folder.
 */
async function seriesFolder(
  libraries: SeriesLibraries,
  { folderPath, libraryId }: SeriesToLocate,
  { discover, mappings, downloadDirectory, paths }: FolderLookup
): Promise<FoundFolder> {
  const exact = await exactSeriesHostDirectory(folderPath, mappings);
  switch (exact.kind) {
    case "mapped":
      return { dir: exact.dir, mappedPath: exact.dir, paths };
    case "mapped-unavailable":
      return { dir: null, mappedPath: exact.mappedPath, paths };
    case "kavita-path":
      return { dir: exact.dir, paths };
    case "refused":
      return { dir: null, paths };
    case "not-applicable":
      break;
  }
  const library = libraries.find((entry) => entry.id === libraryId);
  const libraryPath = libraryRootFor(library, folderPath);
  if (!discover || !libraryPath || !folderPath) return { dir: null, paths };
  const dir = await discoverSeriesHostDirectory(
    libraryPath,
    folderPath,
    downloadDirectory ? [path.resolve(downloadDirectory)] : []
  );
  if (dir === null) return { dir, paths };
  // No mapping leads here, so the series' files are found relative to its folder.
  const toHost = (kavitaPath: string) => {
    const relative = kavitaRelativePath(folderPath, kavitaPath);
    return relative === null
      ? paths.toHost(kavitaPath)
      : path.join(dir, ...relative.split("/"));
  };
  return { dir, paths: { ...paths, toHost } };
}

async function seriesArchives(
  libraries: SeriesLibraries,
  series: SeriesToLocate,
  depth: SeriesArchiveDepth,
  { discover }: { discover: boolean }
): Promise<SeriesArchives> {
  const { libraryPathMappings, downloadDirectory } = getDownloaderSettings();
  const { dir, mappedPath, paths } = await seriesFolder(libraries, series, {
    discover,
    mappings: libraryPathMappings,
    downloadDirectory,
    paths: createPathTranslator(() => libraryPathMappings),
  });
  if (dir === null)
    return { ...unavailableDirectory(series, mappedPath), files: [] };
  try {
    const files = await listCbzFilesAsync(dir, undefined, depth);
    return { dir, reason: null, mappedPath, paths, files };
  } catch (error) {
    if (!isPathUnreachable(error)) throw error;
    return { ...unavailableDirectory(series, mappedPath), files: [] };
  }
}
