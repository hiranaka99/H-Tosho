import path from "node:path";
import type { KavitaClient } from "../kavita/client.js";
import type { KavitaLibrary } from "../kavita/types.js";
import { listCbzFilesAsync } from "../lib/cbz.js";
import { isPathUnreachable } from "../lib/paths.js";
import {
  discoverSeriesHostDirectory,
  exactSeriesHostDirectory,
  libraryRootFor,
  type LibraryPathMapping,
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
export function seriesLibraries(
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
 * How deep H-Tosho must be able to read the series folder. `root` needs only
 * the folder itself and leaves out archives in unreadable subfolders, so the
 * readable ones stay visible. `recursive` needs every subfolder, so a partly
 * readable series is reported unavailable rather than half listed.
 */
export type SeriesArchiveDepth = "root" | "recursive";

type SeriesToLocate = SeriesFolder & { libraryId: number };

/**
 * The folder H-Tosho may change for a Kavita series, with its CBZ files: the
 * exact folder Kavita reports, or the folder an explicit Library Path Mapping
 * names. It never guesses a folder under the library root or the shared
 * download directory, so a write cannot land on another series' folder.
 * `libraries` are the Kavita libraries the caller holds; a caller holding only
 * a client gets them from {@link seriesLibraries}.
 */
export function resolveSeriesArchives(
  libraries: SeriesLibraries,
  series: SeriesToLocate,
  depth: SeriesArchiveDepth
): Promise<SeriesArchives> {
  return seriesArchives(libraries, series, depth, exactFolder);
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
  return seriesArchives(libraries, series, depth, discoveredFolder);
}

/** What a series folder is looked up from: Kavita's paths and local settings. */
type SeriesLookupTarget = {
  libraryPath: string | undefined;
  folderPath: string | null | undefined;
  anchors: string[];
  mappings: LibraryPathMapping[] | undefined;
};
type FoundFolder = { dir: string | null; mappedPath?: string };

/** The lookup for a change: Kavita's own folder or a mapped one, never a guess. */
async function exactFolder(target: SeriesLookupTarget): Promise<FoundFolder> {
  return (
    (await exactSeriesHostDirectory(target.folderPath, target.mappings)) ?? {
      dir: null,
    }
  );
}

/**
 * The lookup for a listing: as for a change, and failing that a folder
 * discovered under the library root or the shared download directory.
 */
async function discoveredFolder(
  target: SeriesLookupTarget
): Promise<FoundFolder> {
  const exact = await exactSeriesHostDirectory(
    target.folderPath,
    target.mappings
  );
  if (exact) return exact;
  if (!target.libraryPath || !target.folderPath) return { dir: null };
  return {
    dir: await discoverSeriesHostDirectory(
      target.libraryPath,
      target.folderPath,
      target.anchors
    ),
  };
}

async function seriesArchives(
  libraries: SeriesLibraries,
  series: SeriesToLocate,
  depth: SeriesArchiveDepth,
  lookup: (target: SeriesLookupTarget) => Promise<FoundFolder>
): Promise<SeriesArchives> {
  const library = libraries.find((entry) => entry.id === series.libraryId);
  const dl = getDownloaderSettings();
  const { dir, mappedPath } = await lookup({
    libraryPath: libraryRootFor(library, series.folderPath),
    folderPath: series.folderPath,
    anchors: dl.downloadDirectory ? [path.resolve(dl.downloadDirectory)] : [],
    mappings: dl.libraryPathMappings,
  });
  if (dir === null) return { ...unavailableDirectory(mappedPath), files: [] };
  try {
    const files = await listCbzFilesAsync(
      dir,
      undefined,
      depth === "recursive" ? "all" : "root"
    );
    return { dir, reason: null, mappedPath, files };
  } catch (error) {
    if (!isPathUnreachable(error)) throw error;
    return { ...unavailableDirectory(mappedPath), files: [] };
  }
}
