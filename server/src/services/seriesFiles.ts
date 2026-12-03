import path from "node:path";
import type { KavitaClient } from "../kavita/client.js";
import type { KavitaLibrary } from "../kavita/types.js";
import { listCbzFilesAsync } from "../lib/cbz.js";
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
type SeriesDirectory =
  { dir: string; reason: null } | { dir: null; reason: string };

export type SeriesArchives = SeriesDirectory & {
  /** Its CBZ files in name order; empty when the folder cannot be reached. */
  files: string[];
};

/**
 * Locate the series directory without reading its archives. Use exact lookup
 * for writes and discovery for callers that allow shared-directory guesses.
 * Omitted lookup retains the original discovery behavior for existing callers.
 */
export async function resolveSeriesDirectory(
  library: Pick<KavitaLibrary, "path" | "paths"> | undefined,
  series: SeriesFolder,
  mode?: SeriesDirectoryLookup
): Promise<SeriesDirectory> {
  const dl = getDownloaderSettings();
  const { dir, unavailableMapping } = await locateSeriesHostDirectory(
    {
      libraryPath: libraryRootFor(library, series.folderPath),
      folderPath: series.folderPath,
      anchors: dl.downloadDirectory ? [path.resolve(dl.downloadDirectory)] : [],
      mappings: dl.libraryPathMappings,
    },
    mode
  );
  if (dir) return { dir, reason: null };
  return {
    dir: null,
    reason: unavailableMapping
      ? `The mapped folder "${unavailableMapping}" is unavailable. Check that the mapped library folder is mounted and accessible in H-Tosho.`
      : "Mount Kavita's library folder at the same path or add a Library Path Mapping in Settings → General → Kavita library folders.",
  };
}

/**
 * The CBZ files of a Kavita series as H-Tosho sees them: Kavita's folder
 * mapped through the library path mappings, the library root or the shared
 * download directory.
 */
export async function resolveSeriesArchives(
  client: Pick<KavitaClient, "getLibraries">,
  series: SeriesFolder & { libraryId: number },
  mode?: SeriesDirectoryLookup
): Promise<SeriesArchives> {
  const libraries = await cachedLibraries(client);
  const library = libraries.find((entry) => entry.id === series.libraryId);
  const directory = await resolveSeriesDirectory(library, series, mode);
  return {
    ...directory,
    files: directory.dir ? await listCbzFilesAsync(directory.dir) : [],
  };
}

/** The actionable reason a series' files are out of reach, for user-facing messages. */
export function unreachableSeriesFiles(series: {
  folderPath?: string | null;
}): string {
  const dl = getDownloaderSettings();
  return `H-Tosho cannot access this series' CBZ files. Kavita folder: ${series.folderPath ?? "(not reported)"}. H-Tosho download directory: ${dl.downloadDirectory || "(not configured)"}. Mount the series' library folder into H-Tosho (or configure the shared download directory)`;
}
