import fs from "node:fs";
import path from "node:path";
import {
  lastSegment,
  pathContains,
  realpathMemo,
  safeRealpath,
} from "../lib/paths.js";
import type { KavitaLibrary } from "./types.js";

/**
 * Resolve the on-disk folder for a Kavita series. Kavita reports paths from its
 * own filesystem view — under Docker that is container paths (/media/Doujins)
 * while this host sees drive letters (Z:\Doujins) or another mount point
 * (/mnt/downloads). Strategy:
 *  1. Use the library path directly when it exists locally (native installs, or
 *     identical mount points in both containers).
 *  2. Otherwise match a known local anchor (e.g. the download directory) by
 *     folder name.
 *  3. When the mount point names differ entirely, match by content: the series'
 *     own subpath — or its trailing segments — under each anchor. The same
 *     physical folder is bind-mounted under different names per container, so
 *     the series folder exists verbatim below the local anchor.
 * Every candidate is verified to exist before being returned; null means no
 * host-side location could be determined.
 */
export interface LibraryPathMapping {
  /** Absolute folder path as seen by Kavita. */
  kavitaPath: string;
  /** The same folder as mounted into H-Tosho. */
  localPath: string;
}

const toPosix = (p: string): string => p.replace(/\\/g, "/");
const toPosixRoot = (p: string) => toPosix(p).replace(/\/+$/, "");

/** Use the remote filesystem's case rules and preserve the reported subpath. */
function kavitaRelativePath(root: string, folder: string): string | null {
  const base = toPosixRoot(root);
  const remote = toPosixRoot(folder);
  const windowsPath = /^[a-z]:(?:\/|$)/i.test(base) || base.startsWith("//");
  const parent = windowsPath ? base.toLowerCase() : base;
  const child = windowsPath ? remote.toLowerCase() : remote;
  if (child === parent) return "";
  if (child.startsWith(parent + "/"))
    return remote.slice(base.length + 1).replace(/^\/+/, "");
  return null;
}

/** Translate a Kavita path using the most specific configured root. */
export function mapKavitaPathToLocalPath(
  kavitaPath: string,
  mappings: LibraryPathMapping[] = []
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
  if (
    relative.split("/").some((segment) => segment === ".." || segment === ".")
  )
    return null;
  const local = path.resolve(mapping.localPath, ...relative.split("/"));
  return pathContains(path.resolve(mapping.localPath), local) ? local : null;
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

const hasDotSegment = (p: string) =>
  toPosix(p)
    .split("/")
    .some((segment) => segment === ".." || segment === ".");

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

  const mapped = mapKavitaPathToLocalPath(folderPath, mappings);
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

/** Each library with its folders mapped to this machine and resolved once. */
function resolvedLibraryRoots(
  libraries: KavitaLibrary[],
  mappings: LibraryPathMapping[]
): { library: KavitaLibrary; roots: string[] }[] {
  return libraries.map((library) => ({
    library,
    roots: (library.paths ?? (library.path ? [library.path] : [])).map((root) =>
      safeRealpath(mapKavitaPathToLocalPath(root, mappings) ?? root)
    ),
  }));
}

/**
 * The path-to-library resolution for many paths: each library folder is mapped
 * to this machine and resolved once, and the returned function names the first
 * library with a folder that contains the path it is given.
 */
export function libraryPathMatcher(
  libraries: KavitaLibrary[],
  mappings: LibraryPathMapping[] = []
): (localPath: string) => KavitaLibrary | undefined {
  const resolved = resolvedLibraryRoots(libraries, mappings);
  return (localPath) => {
    const target = safeRealpath(localPath);
    return resolved.find(({ roots }) =>
      roots.some((root) => pathContains(root, target))
    )?.library;
  };
}

/**
 * Like `libraryPathMatcher()`, for the library a path belongs to when library
 * folders lie inside one another: the returned function names the library
 * with the innermost folder that contains the path, and the first of them
 * when two libraries share that folder. It is made for asking about every
 * archive of a library: where a folder really lies is found out once and
 * remembered for as long as the function is kept.
 */
export function owningLibraryMatcher(
  libraries: KavitaLibrary[],
  mappings: LibraryPathMapping[] = []
): (localPath: string) => KavitaLibrary | undefined {
  const resolved = resolvedLibraryRoots(libraries, mappings);
  const realpath = realpathMemo();
  return (localPath) => {
    const target = realpath(localPath);
    let owner: KavitaLibrary | undefined;
    // Folders that contain one path contain each other: the longest is innermost.
    let innermost = -1;
    for (const { library, roots } of resolved)
      for (const root of roots) {
        const depth = root.replace(/[\\/]+$/, "").length;
        if (depth > innermost && pathContains(root, target)) {
          owner = library;
          innermost = depth;
        }
      }
    return owner;
  };
}

export function libraryContainingPath(
  libraries: KavitaLibrary[],
  localPath: string,
  mappings: LibraryPathMapping[] = []
): KavitaLibrary | undefined {
  return libraryPathMatcher(libraries, mappings)(localPath);
}

export function mapLocalPathToKavita(
  localPath: string,
  mappings: LibraryPathMapping[] = []
): string {
  const target = safeRealpath(path.resolve(localPath));
  const roots = mappings
    .map((mapping) => ({
      mapping,
      root: safeRealpath(path.resolve(mapping.localPath)),
    }))
    .toSorted((a, b) => b.root.length - a.root.length);
  const matched = roots.find((entry) => pathContains(entry.root, target));
  if (!matched) return localPath;
  return (
    matched.mapping.kavitaPath.replace(/[\\/]+$/, "") +
    "/" +
    path.relative(matched.root, target).replace(/\\/g, "/")
  );
}
