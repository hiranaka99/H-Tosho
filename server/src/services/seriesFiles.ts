import path from "node:path";
import type { KavitaClient } from "../kavita/client.js";
import type { KavitaLibrary } from "../kavita/types.js";
import { listCbzFilesAsync } from "../lib/cbz.js";
import { isPathUnreachable } from "../lib/paths.js";
import {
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

/**
 * A sync job renames many series with one client; their library roots do not
 * change from series to series. Short-lived and per client, failures uncached.
 */
const LIBRARY_CACHE_MS = 30_000;
const libraryCache = new WeakMap<
  Pick<KavitaClient, "getLibraries">,
  { at: number; libraries: Promise<KavitaLibrary[]> }
>();

/**
 * The libraries to resolve a series against, for a caller that holds a Kavita
 * client rather than its libraries. This module's one library cache.
 */
export function cachedKavitaLibraries(
  client: Pick<KavitaClient, "getLibraries">
): Promise<KavitaLibrary[]> {
  const hit = libraryCache.get(client);
  if (hit && Date.now() - hit.at < LIBRARY_CACHE_MS) return hit.libraries;
  const entry = { at: Date.now(), libraries: client.getLibraries() };
  libraryCache.set(client, entry);
  entry.libraries.catch(() => {
    if (libraryCache.get(client) === entry) libraryCache.delete(client);
  });
  return entry.libraries;
}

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
 * a client gets them from {@link cachedKavitaLibraries}.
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
