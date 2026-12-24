import fs from "node:fs";
import path from "node:path";
import {
  lastSegment,
  pathContains,
  realpathMemo,
  safeRealpathAsync,
} from "../lib/paths.js";
import { mapLimit } from "../lib/http.js";
import { getDownloaderSettings } from "../services/settings.js";
import {
  hasDotSegment,
  remoteIgnoresCase,
  remoteRootKey,
  toPosix,
  toPosixRoot,
} from "./remoteRoots.js";
import type { KavitaLibrary } from "./types.js";

/** One Library Path Mapping: a library folder as Kavita and H-Tosho each see it. */
export interface LibraryPathMapping {
  /** Absolute folder path as seen by Kavita. */
  kavitaPath: string;
  /** The same folder as mounted into H-Tosho. */
  localPath: string;
}

/** Where a translator reads its Library Path Mappings from, once. */
export type LibraryPathMappingSource = () =>
  readonly LibraryPathMapping[] | undefined;

/**
 * The Library Path Mapping module's translator, answering from the mappings
 * its source held when it was created. The two directions differ on purpose:
 * - Kavita→host follows the remote filesystem's case rules (Windows drive and
 *   UNC `//server/share` roots case-insensitive, POSIX roots case-sensitive),
 *   takes the most specific matching root, refuses `..` and `.` segments and
 *   any result outside the mapped host folder, and does not resolve symlinks.
 * - Host→Kavita resolves symlinks on both sides, compares by plain host path
 *   containment with no remote case rule, and joins with `/`, so a Windows
 *   Kavita root yields mixed separators (`Z:\Manga/sub`). The mapped folder
 *   itself gives its Kavita root without a trailing separator. When two
 *   mappings share a host folder, the first in mapping order answers.
 */
export interface PathTranslator {
  /** The mapped host path, or the Kavita-reported path when none applies. */
  toHost: (kavitaPath: string) => string;
  /** The mapped host path, or null when no mapping applies. */
  toHostOrNull: (kavitaPath: string) => string | null;
  /** The path as Kavita sees it, or the host path when no mapping applies. */
  toKavita: (localPath: string) => Promise<string>;
  /** Each mapping's host folder exactly as configured, in mapping order. */
  hostRoots: () => string[];
}

const downloaderMappings: LibraryPathMappingSource = () =>
  getDownloaderSettings().libraryPathMappings;

/**
 * A translator over a snapshot of the source's mappings (by default the
 * downloader settings). An operation creates one at its start and routes every
 * translation through it, so a settings save mid-operation cannot mix two
 * versions of the mappings in one decision.
 */
export function createPathTranslator(
  source: LibraryPathMappingSource = downloaderMappings
): PathTranslator {
  const mappings = (source() ?? []).map(({ kavitaPath, localPath }) => ({
    kavitaPath,
    localPath,
  }));
  return {
    toHost: (kavitaPath) => kavitaToHost(kavitaPath, mappings) ?? kavitaPath,
    toHostOrNull: (kavitaPath) => kavitaToHost(kavitaPath, mappings),
    toKavita: (localPath) => hostToKavita(localPath, mappings),
    hostRoots: () => mappings.map((mapping) => mapping.localPath),
  };
}

/** Use the remote filesystem's case rules and preserve the reported subpath. */
export function kavitaRelativePath(
  root: string,
  folder: string
): string | null {
  const base = toPosixRoot(root);
  const remote = toPosixRoot(folder);
  const parent = remoteRootKey(base);
  const child = remoteIgnoresCase(base) ? remote.toLowerCase() : remote;
  if (child === parent) return "";
  if (child.startsWith(parent + "/"))
    return remote.slice(base.length + 1).replace(/^\/+/, "");
  return null;
}

/** Translate a Kavita path using the most specific configured root. */
function kavitaToHost(
  kavitaPath: string,
  mappings: readonly LibraryPathMapping[]
): string | null {
  const match = mappings
    .flatMap((mapping) => {
      const relative = kavitaRelativePath(mapping.kavitaPath, kavitaPath);
      return relative === null ? [] : [{ mapping, relative }];
    })
    .toSorted(
      (a, b) =>
        toPosixRoot(b.mapping.kavitaPath).length -
        toPosixRoot(a.mapping.kavitaPath).length
    )[0];
  if (!match) return null;
  const { mapping, relative } = match;
  if (hasDotSegment(relative)) return null;
  const local = path.resolve(mapping.localPath, ...relative.split("/"));
  return pathContains(path.resolve(mapping.localPath), local) ? local : null;
}

/** Translate a host path back through the most specific mapped host folder. */
async function hostToKavita(
  localPath: string,
  mappings: readonly LibraryPathMapping[]
): Promise<string> {
  const target = await safeRealpathAsync(path.resolve(localPath));
  const roots = await mapLimit(mappings, 16, async (mapping) => ({
    mapping,
    root: await safeRealpathAsync(path.resolve(mapping.localPath)),
  }));
  const matched = roots
    .toSorted((a, b) => b.root.length - a.root.length)
    .find((entry) => pathContains(entry.root, target));
  if (!matched) return localPath;
  const base = matched.mapping.kavitaPath.replace(/[\\/]+$/, "");
  const relative = path.relative(matched.root, target).replace(/\\/g, "/");
  if (relative) return `${base}/${relative}`;
  // The mapped folder itself: its Kavita root, keeping the separator only
  // where it is the root of a filesystem (`/`, `Z:/`).
  return base === "" || /^[a-z]:$/i.test(base) ? `${base}/` : base;
}

/**
 * The library folder a series lives in, as Kavita names it. A library can have
 * several folders, and a series' subpath is relative to the one containing it;
 * the first folder is the answer only when none contains the series.
 */
export function libraryRootFor(
  library: Pick<KavitaLibrary, "path" | "paths"> | undefined,
  folderPath: string | null | undefined
): string | undefined {
  const containing = (library?.paths ?? [])
    .filter(
      (root) => folderPath && kavitaRelativePath(root, folderPath) !== null
    )
    .toSorted((a, b) => toPosixRoot(b).length - toPosixRoot(a).length);
  return containing[0] ?? library?.path;
}

const isDirAsync = async (p: string) => {
  try {
    return (await fs.promises.stat(p)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Where Kavita's own path or an explicit Library Path Mapping puts a series
 * folder. Every outcome but `not-applicable` is final: nothing may be guessed
 * in its place.
 * - `mapped`: a Library Path Mapping names the folder and it exists here.
 * - `mapped-unavailable`: a mapping names the folder but it is missing here.
 * - `kavita-path`: Kavita's own path exists on this machine.
 * - `refused`: Kavita reports no folder, or a path with a `..` or `.` segment.
 * - `not-applicable`: no mapping applies and Kavita's path is not here, so a
 *   read-only caller may still use {@link discoverSeriesHostDirectory}.
 */
export type ExactSeriesFolder =
  | { kind: "mapped"; dir: string }
  | { kind: "mapped-unavailable"; mappedPath: string }
  | { kind: "kavita-path"; dir: string }
  | { kind: "refused" }
  | { kind: "not-applicable" };

/** The exact folder for a series; see {@link ExactSeriesFolder}. */
export async function exactSeriesHostDirectory(
  folderPath: string | null | undefined,
  mappings: LibraryPathMapping[] = []
): Promise<ExactSeriesFolder> {
  if (!folderPath || hasDotSegment(folderPath)) return { kind: "refused" };

  const mapped = kavitaToHost(folderPath, mappings);
  if (mapped) {
    return (await isDirAsync(mapped))
      ? { kind: "mapped", dir: mapped }
      : { kind: "mapped-unavailable", mappedPath: mapped };
  }
  // On Windows a single leading slash is relative to the current drive.
  if (
    path.isAbsolute(folderPath) &&
    !(process.platform === "win32" && /^[\\/](?![\\/])/.test(folderPath)) &&
    (await isDirAsync(folderPath))
  )
    return { kind: "kavita-path", dir: folderPath };
  return { kind: "not-applicable" };
}

/**
 * Guess a series folder Kavita sees at another path: its subpath under the
 * library root when that exists here or a local anchor (the download
 * directory) carries the library's folder name, then its trailing segments
 * under any of them, deepest first. Only for read-only callers; a write must
 * use {@link exactSeriesHostDirectory}.
 */
export async function discoverSeriesHostDirectory(
  libraryPath: string,
  folderPath: string,
  anchors: string[]
): Promise<string | null> {
  if (hasDotSegment(folderPath)) return null;
  const rel =
    kavitaRelativePath(libraryPath, folderPath) ?? toPosix(folderPath);

  const roots: string[] = [];
  if (await isDirAsync(libraryPath)) roots.push(libraryPath);
  const want = lastSegment(libraryPath);
  for (const a of anchors) if (lastSegment(a) === want) roots.push(a);

  for (const root of roots) {
    const candidate = rel ? path.join(root, ...rel.split("/")) : root;
    if (await isDirAsync(candidate)) return candidate;
  }

  if (!rel) return null;
  const tail = rel.split("/");
  const fallbackAnchors = [libraryPath, ...anchors];
  for (let depth = Math.min(3, tail.length); depth >= 1; depth--) {
    for (const a of fallbackAnchors) {
      const candidate = path.join(a, ...tail.slice(-depth));
      if (await isDirAsync(candidate)) return candidate;
    }
  }
  return null;
}

/** Resolve mapped roots in library order, bounding I/O across all libraries. */
async function resolvedLibraryRoots(
  libraries: KavitaLibrary[],
  mappings: LibraryPathMapping[]
) {
  const folders = libraries.flatMap((library) =>
    (library.paths ?? (library.path ? [library.path] : [])).map((root) => ({
      library,
      folder: kavitaToHost(root, mappings) ?? root,
    }))
  );
  return mapLimit(folders, 16, async ({ library, folder }) => ({
    library,
    root: await safeRealpathAsync(folder),
  }));
}

/**
 * The path-to-library resolution for many paths: each library folder is mapped
 * to this machine and resolved once, and the returned function names the first
 * library with a folder that contains the path it is given.
 */
export async function libraryPathMatcher(
  libraries: KavitaLibrary[],
  mappings: LibraryPathMapping[] = []
) {
  const resolved = await resolvedLibraryRoots(libraries, mappings);
  return async (localPath: string) => {
    const target = await safeRealpathAsync(localPath);
    return resolved.find(({ root }) => pathContains(root, target))?.library;
  };
}

// Containing roots are nested, so the longest is innermost. A stable sort
// preserves library order when multiple libraries share the same root.
const rootLength = (root: string) => root.replace(/[\\/]+$/, "").length;

/**
 * Like `libraryPathMatcher()`, for the library a path belongs to when library
 * folders lie inside one another: the returned function names the library
 * with the innermost folder that contains the path, and the first of them
 * when two libraries share that folder. It is made for asking about every
 * archive of a library: where a folder really lies is found out once and
 * remembered for as long as the function is kept.
 */
export async function owningLibraryMatcher(
  libraries: KavitaLibrary[],
  mappings: LibraryPathMapping[] = []
) {
  const resolved = (await resolvedLibraryRoots(libraries, mappings)).toSorted(
    (a, b) => rootLength(b.root) - rootLength(a.root)
  );
  const realpath = realpathMemo();
  return async (localPath: string) => {
    const target = await realpath(localPath);
    return resolved.find(({ root }) => pathContains(root, target))?.library;
  };
}

export async function libraryContainingPath(
  libraries: KavitaLibrary[],
  localPath: string,
  mappings: LibraryPathMapping[] = []
): Promise<KavitaLibrary | undefined> {
  const match = await libraryPathMatcher(libraries, mappings);
  return match(localPath);
}
