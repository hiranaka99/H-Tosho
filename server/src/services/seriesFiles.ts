import path from "node:path";
import type { KavitaClient } from "../kavita/client.js";
import type { KavitaLibrary } from "../kavita/types.js";
import { listCbzFilesAsync } from "../lib/cbz.js";
import { isPathUnreachable } from "../lib/paths.js";
import {
  libraryRootFor,
  locateSeriesHostDirectory,
  type SeriesDirectoryLookup,
} from "../kavita/libraryPaths.js";
import { getDownloaderSettings } from "./settings.js";

/**
 * A sync job renames many series with one client; their library roots do not
 * change from series to series. Short-lived and per client, failures uncached.
 */
const LIBRARY_CACHE_MS = 30_000;
const libraryCache = new WeakMap<
  Pick<KavitaClient, "getLibraries">,
  { at: number; libraries: Promise<KavitaLibrary[]> }
>();
function cachedLibraries(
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

function unavailableDirectory(mappedPath?: string): UnavailableSeriesDirectory {
  return {
    dir: null,
    reason: mappedPath
      ? `The mapped folder "${mappedPath}" is unavailable. Check that the mapped library folder is mounted and accessible in H-Tosho.`
      : "Mount Kavita's library folder at the same path or add a Library Path Mapping in Settings → Kavita → Kavita library folders.",
  };
}

/**
 * Locate the series directory without reading its archives. Use exact lookup
 * for writes and discovery for callers that allow shared-directory guesses.
 */
export async function resolveSeriesDirectory(
  library: Pick<KavitaLibrary, "path" | "paths"> | undefined,
  series: SeriesFolder,
  mode: SeriesDirectoryLookup
): Promise<SeriesDirectory> {
  const dl = getDownloaderSettings();
  const { dir, mappedPath } = await locateSeriesHostDirectory(
    {
      libraryPath: libraryRootFor(library, series.folderPath),
      folderPath: series.folderPath,
      anchors: dl.downloadDirectory ? [path.resolve(dl.downloadDirectory)] : [],
      mappings: dl.libraryPathMappings,
    },
    mode
  );
  return dir === null
    ? unavailableDirectory(mappedPath)
    : { dir, reason: null, mappedPath };
}

/**
 * The CBZ files of a Kavita series as H-Tosho sees them: Kavita's folder
 * mapped through the library path mappings, the library root or the shared
 * download directory.
 */
export async function resolveSeriesArchives(
  client: Pick<KavitaClient, "getLibraries">,
  series: SeriesFolder & { libraryId: number },
  mode: SeriesDirectoryLookup,
  { requireAllDirectories = false } = {}
): Promise<SeriesArchives> {
  const libraries = await cachedLibraries(client);
  const library = libraries.find((entry) => entry.id === series.libraryId);
  const directory = await resolveSeriesDirectory(library, series, mode);
  if (directory.dir === null) return { ...directory, files: [] };
  try {
    const files = await listCbzFilesAsync(
      directory.dir,
      undefined,
      requireAllDirectories ? "all" : "root"
    );
    return { ...directory, files };
  } catch (error) {
    if (!isPathUnreachable(error)) throw error;
    return { ...unavailableDirectory(directory.mappedPath), files: [] };
  }
}
