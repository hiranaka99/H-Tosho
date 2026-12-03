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

const toPosixRoot = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");

const toPosix = (p: string): string => p.replace(/\\/g, "/");

/** Translate a Kavita path using the most specific configured root. */
export function mapKavitaPathToLocalPath(
  kavitaPath: string,
  mappings: LibraryPathMapping[] = []
): string | null {
  const remote = toPosixRoot(kavitaPath);
  const matches = mappings
    .filter((mapping) => {
      const root = toPosixRoot(mapping.kavitaPath);
      const windowsPath = /^[a-z]:\//i.test(root) || root.startsWith("//");
      const a = windowsPath ? remote.toLowerCase() : remote;
      const b = windowsPath ? root.toLowerCase() : root;
      return a === b || a.startsWith(b + "/");
    })
    .toSorted(
      (a, b) =>
        toPosixRoot(b.kavitaPath).length - toPosixRoot(a.kavitaPath).length
    );
  const mapping = matches[0];
  if (!mapping) return null;
  const relative = remote
    .slice(toPosixRoot(mapping.kavitaPath).length)
    .replace(/^\/+/, "");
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
    .filter((root) => folderPath && pathContains(root, folderPath))
    .toSorted((a, b) => b.length - a.length);
  return containing[0] ?? library?.path;
}

export function resolveSeriesHostDir(opts: {
  libraryPath?: string | null;
  folderPath?: string | null;
  anchors: string[];
  mappings?: LibraryPathMapping[];
}): string | null {
  const { libraryPath, folderPath, anchors } = opts;
  if (folderPath) {
    if (
      folderPath
        .replace(/\\/g, "/")
        .split("/")
        .some((segment) => segment === ".." || segment === ".")
    )
      return null;
    const mapped = mapKavitaPathToLocalPath(folderPath, opts.mappings);
    if (mapped) {
      // An explicit mapping takes precedence over guessed download folders.
      // A missing mount must not redirect a rename to another library.
      try {
        return fs.statSync(mapped).isDirectory() ? mapped : null;
      } catch {
        return null;
      }
    }
  }
  if (!libraryPath || !folderPath) return null;
  // Series subpath = folderPath with the library prefix stripped (Kavita-side paths).
  const lib = toPosix(libraryPath).replace(/\/+$/, "");
  let rel = toPosix(folderPath);
  if (rel.startsWith(lib + "/")) rel = rel.slice(lib.length + 1);
  else if (rel === lib) rel = "";

  // Candidate roots, most specific first: the library path itself when it exists
  // locally, then anchors whose folder name matches the library's.
  const roots: string[] = [];
  if (fs.existsSync(libraryPath)) roots.push(libraryPath);
  const want = lastSegment(libraryPath);
  for (const a of anchors) if (lastSegment(a) === want) roots.push(a);

  for (const root of roots) {
    if (!rel) return root;
    const candidate = path.join(root, ...rel.split("/"));
    if (fs.existsSync(candidate)) return candidate;
  }

  // Mount point names differ (e.g. /media/Doujins vs /mnt/downloads): fall back
  // to the series folder's own trailing segments under every anchor. Deeper
  // matches are tried first so a nested layout wins over a bare name collision.
  if (!rel) return null;
  const tail = rel.split("/");
  const fallbackAnchors = [libraryPath, ...anchors];
  for (let depth = Math.min(3, tail.length); depth >= 1; depth--) {
    for (const a of fallbackAnchors) {
      const candidate = path.join(a, ...tail.slice(-depth));
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const existsAsync = (p: string) =>
  fs.promises.access(p).then(
    () => true,
    () => false
  );
const isDirAsync = async (p: string) => {
  try {
    return (await fs.promises.stat(p)).isDirectory();
  } catch {
    return false;
  }
};

type SeriesHostDirOptions = {
  libraryPath?: string | null;
  folderPath?: string | null;
  anchors: string[];
  mappings?: LibraryPathMapping[];
};

export type SeriesDirectoryLookup = "exact" | "discovery";

export async function resolveSeriesHostDirAsync(
  opts: SeriesHostDirOptions
): Promise<string | null> {
  return (await locateSeriesHostDirectory(opts)).dir;
}

export async function locateSeriesHostDirectory(
  opts: SeriesHostDirOptions,
  mode?: SeriesDirectoryLookup
): Promise<{ dir: string | null; unavailableMapping?: string }> {
  const { libraryPath, folderPath, anchors } = opts;
  if (
    !folderPath ||
    toPosix(folderPath)
      .split("/")
      .some((segment) => segment === ".." || segment === ".")
  )
    return { dir: null };

  const mapped = mapKavitaPathToLocalPath(folderPath, opts.mappings);
  if (mapped) {
    return (await isDirAsync(mapped))
      ? { dir: mapped }
      : { dir: null, unavailableMapping: mapped };
  }
  // On Windows a single leading slash is relative to the current drive.
  if (
    mode &&
    path.isAbsolute(folderPath) &&
    !(process.platform === "win32" && /^[\\/](?![\\/])/.test(folderPath)) &&
    (await isDirAsync(folderPath))
  )
    return { dir: folderPath };

  if (mode === "exact" || !libraryPath) return { dir: null };
  return {
    dir: await discoverSeriesHostDirectory(
      libraryPath,
      folderPath,
      anchors,
      mode === "discovery"
    ),
  };
}

async function discoverSeriesHostDirectory(
  libraryPath: string,
  folderPath: string,
  anchors: string[],
  directoriesOnly: boolean
): Promise<string | null> {
  const lib = toPosix(libraryPath).replace(/\/+$/, "");
  let rel = toPosix(folderPath);
  if (rel.startsWith(lib + "/")) rel = rel.slice(lib.length + 1);
  else if (rel === lib) rel = "";

  const roots: string[] = [];
  const exists = directoriesOnly ? isDirAsync : existsAsync;
  if (await exists(libraryPath)) roots.push(libraryPath);
  const want = lastSegment(libraryPath);
  for (const a of anchors) if (lastSegment(a) === want) roots.push(a);

  for (const root of roots) {
    const candidate = rel ? path.join(root, ...rel.split("/")) : root;
    if ((!rel && !directoriesOnly) || (await exists(candidate)))
      return candidate;
  }

  if (!rel) return null;
  const tail = rel.split("/");
  const fallbackAnchors = [libraryPath, ...anchors];
  for (let depth = Math.min(3, tail.length); depth >= 1; depth--) {
    for (const a of fallbackAnchors) {
      const candidate = path.join(a, ...tail.slice(-depth));
      if (await exists(candidate)) return candidate;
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
