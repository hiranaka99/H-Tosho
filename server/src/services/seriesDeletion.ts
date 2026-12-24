import fs from "node:fs";
import path from "node:path";
import { errnoCode } from "../contracts/guards.js";
import type { KavitaClient } from "../kavita/client.js";
import type { PathTranslator } from "../kavita/libraryPaths.js";
import type { KavitaLibrary, KavitaSeries } from "../kavita/types.js";
import {
  canonicalPathAsync,
  isPathUnreachable,
  pathContains,
} from "../lib/paths.js";
import {
  fileKey,
  noRecordedFiles,
  recordedFiles,
  resolveSeriesArchives,
} from "./seriesFiles.js";
import { getDownloaderSettings } from "./settings.js";

type SeriesInLibrary = Pick<KavitaSeries, "id" | "libraryId" | "folderPath">;
type LibraryFolders = Pick<KavitaLibrary, "id" | "path" | "paths">;

export type SeriesDeletionFolder =
  | {
      dir: string;
      reason: null;
      /** Every .cbz under the folder, whichever series it belongs to. */
      files: string[];
      /** The mappings `dir` was found by, for every later step of the deletion. */
      paths: PathTranslator;
    }
  | { dir: null; reason: string };

type DeletionFolder = Extract<SeriesDeletionFolder, { reason: null }>;

/**
 * The folder a series' files may be deleted from, or why nothing may be. It is
 * the exact folder Kavita reports or a Library Path Mapping names, never a
 * guessed one, and it lies strictly inside a known library root: a series
 * whose folder is the root itself would put the whole library up for deletion.
 * Pass libraries read from Kavita now, not a list cached before a library lost
 * a folder. The pickers and the delete Tasks both ask here, so a picker never
 * offers what its Task then refuses.
 */
export async function resolveSeriesDeletion(
  libraries: readonly LibraryFolders[],
  series: SeriesInLibrary
): Promise<SeriesDeletionFolder> {
  const lib = libraries.find((entry) => entry.id === series.libraryId);
  const { downloadDirectory } = getDownloaderSettings();
  const found = await resolveSeriesArchives(libraries, series, "root");
  if (found.dir === null) return { dir: null, reason: found.reason };
  const { dir, files, paths } = found;
  // Compared as the filesystem spells them, so a folder Kavita reports in
  // other letter case is still found inside its root on Windows.
  const [realDir, ...trustedRoots] = await Promise.all(
    [
      dir,
      ...(lib?.paths ?? (lib?.path ? [lib.path] : [])).map(paths.toHost),
      ...paths.hostRoots(),
      ...(downloadDirectory ? [path.resolve(downloadDirectory)] : []),
    ].map((value) => canonicalPathAsync(value))
  );
  if (
    trustedRoots.includes(realDir) ||
    !trustedRoots.some((root) => pathContains(root, realDir))
  )
    return {
      dir: null,
      reason: `Refusing to delete ${dir}: it is not strictly inside a known library root`,
    };
  return { dir, reason: null, files, paths };
}

/** Whether Kavita still records `file` for the series. */
export async function kavitaRecordsFile(
  client: Pick<KavitaClient, "getChaptersBySeries">,
  seriesId: number,
  file: string,
  paths: PathTranslator
): Promise<boolean> {
  return (await recordedFiles(client, seriesId, paths)).has(fileKey(file));
}

/** Only a clear "no such file" counts: an unreadable folder may still hold it. */
async function isGone(file: string): Promise<boolean> {
  try {
    await fs.promises.stat(file);
    return false;
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes(errnoCode(error) ?? "");
  }
}

export interface DeletableArchives {
  /** The series' own archives; `name` is the path inside the series folder. */
  files: { path: string; name: string }[];
  /** Archives in the folder that Kavita does not record for this series. */
  unlisted: number;
  /** Whether deleting the one archive in `files` leaves the series with none. */
  onlyFile: boolean;
}

/**
 * The archives in `folder` that belong to this series. Several series can
 * share a folder, such as an artist's, so being in it is not enough: Kavita
 * must record the file for the series.
 */
export async function deletableArchives(
  client: Pick<KavitaClient, "getChaptersBySeries">,
  seriesId: number,
  folder: DeletionFolder
): Promise<DeletableArchives> {
  const recorded = await recordedFiles(client, seriesId, folder.paths);
  const own = folder.files.filter((file) => recorded.has(fileKey(file)));
  let onlyFile = own.length === 1;
  if (onlyFile) {
    // Kavita can also record files in another library folder, in a subfolder
    // H-Tosho cannot read, in another format, or deleted since its last scan.
    const root = fileKey(folder.dir);
    const others = [...recorded].filter((key) => key !== fileKey(own[0]));
    const gone = await Promise.all(
      others.map(async (key) => pathContains(root, key) && (await isGone(key)))
    );
    onlyFile = gone.every(Boolean);
  }
  return {
    files: own.map((file) => ({
      path: file,
      name: path.relative(folder.dir, file),
    })),
    unlisted: folder.files.length - own.length,
    onlyFile,
  };
}

/** Folders that thumbnailers and macOS add; Kavita ignores them too. */
const SYSTEM_FOLDERS = new Set([
  "@eadir",
  ".@__thumb",
  "__macosx",
  ".yacreaderlibrary",
]);
const COVER_FILE =
  /^(?:cover|folder|poster|thumb|thumbnail|banner|fanart|logo)\.(?:jpe?g|png|webp|gif|avif|bmp)$/i;
const METADATA_FILE = /\.(?:xml|json|opf|nfo|txt|url|db|ini)$/i;

/**
 * Whether a file only accompanies the books around it: a cover, metadata or a
 * system file. Anything else, such as a page image or a book in any format,
 * may be another series' content or not scanned by Kavita yet.
 */
function isSideFile(relative: string): boolean {
  const segments = relative.split(/[\\/]/);
  const name = segments.pop() ?? "";
  return (
    segments.some((segment) => SYSTEM_FOLDERS.has(segment.toLowerCase())) ||
    name.startsWith("._") ||
    name === ".DS_Store" ||
    COVER_FILE.test(name) ||
    METADATA_FILE.test(name)
  );
}

/** Everything under `dir`, folders before their contents. Links are entries, never followed. */
async function walkFolder(
  dir: string
): Promise<{ files: string[]; folders: string[] }> {
  const files: string[] = [];
  const folders = [dir];
  // The list grows while it is walked.
  for (const folder of folders)
    for (const entry of await fs.promises.readdir(folder, {
      withFileTypes: true,
    }))
      (entry.isDirectory() ? folders : files).push(
        path.join(folder, entry.name)
      );
  return { files, folders };
}

/** Every folder above `file`, up to and including `root`. */
function foldersAbove(root: string, file: string): string[] {
  const folders: string[] = [];
  let folder = file;
  do folders.push((folder = path.dirname(folder)));
  while (folder !== root);
  return folders;
}

export type SeriesFilesDeletion =
  | {
      reason: null;
      /** How many files to delete Kavita records for the series, in any format. */
      own: number;
      /** How many covers, metadata and system files go with them. */
      sideFiles: number;
      /** How many files stay, of every kind. */
      unlisted: number;
      /** Nothing stays, so the folder itself goes too. */
      wholeFolder: boolean;
      /** The files to delete, then the folders to remove, parents first. */
      files: string[];
      folders: string[];
    }
  | { reason: string };

/**
 * What "Delete files" deletes from a folder `resolveSeriesDeletion()` accepted:
 * the files Kavita records for the series, and each folder, the series folder
 * included, that holds nothing else but side files. The dialog and the delete
 * Task both ask here, the Task again right before it deletes.
 */
export async function planSeriesFilesDeletion(
  client: Pick<KavitaClient, "getChaptersBySeries">,
  seriesId: number,
  { dir, paths }: DeletionFolder
): Promise<SeriesFilesDeletion> {
  const recorded = await recordedFiles(client, seriesId, paths);
  const root = path.resolve(dir);
  let found: Awaited<ReturnType<typeof walkFolder>>;
  try {
    found = await walkFolder(root);
  } catch (error) {
    if (!isPathUnreachable(error)) throw error;
    return {
      reason: `H-Tosho cannot read everything in "${dir}", so it cannot tell which files belong to this series. Check the folder's permissions, then try again.`,
    };
  }
  const own = new Set(
    found.files.filter((file) => recorded.has(fileKey(file)))
  );
  if (found.files.length && !own.size) return { reason: noRecordedFiles(dir) };
  const holdsOwn = new Set<string>();
  const holdsOthers = new Set<string>();
  for (const file of found.files) {
    const holds = own.has(file)
      ? holdsOwn
      : isSideFile(path.relative(root, file))
        ? null
        : holdsOthers;
    if (holds) for (const folder of foldersAbove(root, file)) holds.add(folder);
  }
  // Parents come first, so what is in a folder that goes, goes with it.
  const going = new Set<string>();
  for (const folder of found.folders)
    if (
      !found.files.length ||
      going.has(path.dirname(folder)) ||
      (holdsOwn.has(folder) && !holdsOthers.has(folder))
    )
      going.add(folder);
  const files = found.files.filter(
    (file) => own.has(file) || going.has(path.dirname(file))
  );
  return {
    reason: null,
    own: own.size,
    sideFiles: files.length - own.size,
    unlisted: found.files.length - files.length,
    wholeFolder: going.has(root),
    files,
    folders: [...going],
  };
}

/** A `catch` handler that ignores only errors with these codes. */
const ignoring =
  (...codes: string[]) =>
  (error: unknown) => {
    if (!codes.includes(errnoCode(error) ?? "")) throw error;
  };

/**
 * Carry out a plan. Files go one by one and folders only when empty, so a file
 * that appeared since the plan was made survives. Returns whether `dir` itself
 * is gone.
 */
export async function deleteSeriesFiles(
  dir: string,
  plan: Extract<SeriesFilesDeletion, { reason: null }>
): Promise<boolean> {
  const root = path.resolve(dir);
  if (plan.wholeFolder && (await fs.promises.lstat(root)).isSymbolicLink()) {
    // Only the link is in the library; what it points to stays.
    await fs.promises.unlink(root);
    return true;
  }
  for (const file of plan.files)
    await fs.promises.unlink(file).catch(ignoring("ENOENT"));
  for (const folder of plan.folders.toReversed())
    await fs.promises
      .rmdir(folder)
      .catch(ignoring("ENOENT", "ENOTEMPTY", "EEXIST"));
  return plan.wholeFolder && (await isGone(root));
}
