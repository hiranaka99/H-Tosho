import path from "node:path";
import type { KavitaClient } from "../kavita/client.js";
import type { KavitaLibrary } from "../kavita/types.js";
import { listCbzFilesAsync, resolveSeriesHostDirAsync } from "../lib/cbz.js";
import { libraryRootFor } from "../kavita/libraryPaths.js";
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

export interface SeriesArchives {
  /** The series folder on this machine, or null when it cannot be reached. */
  dir: string | null;
  /** Its CBZ files in name order; empty when the folder cannot be reached. */
  files: string[];
}

/**
 * The CBZ files of a Kavita series as H-Tosho sees them: Kavita's folder
 * mapped through the library path mappings, the library root or the shared
 * download directory.
 */
export async function resolveSeriesArchives(
  client: Pick<KavitaClient, "getLibraries">,
  series: { libraryId: number; folderPath?: string | null }
): Promise<SeriesArchives> {
  const libraries = await cachedLibraries(client);
  const library = libraries.find((entry) => entry.id === series.libraryId);
  const dl = getDownloaderSettings();
  const dir = await resolveSeriesHostDirAsync({
    libraryPath: libraryRootFor(library, series.folderPath),
    folderPath: series.folderPath,
    anchors: dl.downloadDirectory ? [path.resolve(dl.downloadDirectory)] : [],
    mappings: dl.libraryPathMappings,
  });
  return { dir, files: dir ? await listCbzFilesAsync(dir) : [] };
}

/** The actionable reason a series' files are out of reach, for user-facing messages. */
export function unreachableSeriesFiles(series: {
  folderPath?: string | null;
}): string {
  const dl = getDownloaderSettings();
  return `H-Tosho cannot access this series' CBZ files. Kavita folder: ${series.folderPath ?? "(not reported)"}. H-Tosho download directory: ${dl.downloadDirectory || "(not configured)"}. Mount the series' library folder into H-Tosho (or configure the shared download directory)`;
}
