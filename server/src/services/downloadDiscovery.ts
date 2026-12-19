import fs from "node:fs/promises";
import path from "node:path";
import type { DownloadDiscoveryCommand } from "../contracts/jobs.js";
import { jobQueue, JobCancelled, type Job, type LogFn } from "../jobs/queue.js";
import {
  rememberLibraries,
  rememberTargets,
  throwIfJobCancelled,
} from "../jobs/context.js";
import { KavitaClient } from "../kavita/client.js";
import {
  createPathTranslator,
  libraryContainingPath,
} from "../kavita/libraryPaths.js";
import { waitForScan } from "../kavita/scans.js";
import { pathContains } from "../lib/paths.js";
import { mapLimit, sleep } from "../lib/http.js";
import { repairMissingCoverWithinLock } from "./coverRepairWithinLock.js";
import { getDownloaderSettings, getKavitaConnection } from "./settings.js";
import {
  currentMatchConnection,
  scanMatchSuggestions,
} from "./matchSuggestions.js";

/** Persist follow-up work; provider availability must never hold a download open. */
export function queueDownloadedMatchDiscovery(
  outputPath: string,
  seriesName?: string
): number | undefined {
  const connection = getKavitaConnection();
  if (!connection.baseUrl || !connection.apiKey) return undefined;
  const command: DownloadDiscoveryCommand = {
    path: path.resolve(outputPath),
    connectionKey: currentMatchConnection(),
    ...(seriesName?.trim() ? { seriesName: seriesName.trim() } : {}),
  };
  // A completion during a running check needs a follow-up, but queued checks can coalesce.
  const queued = jobQueue
    .active()
    .find(
      (job) =>
        job.type === "scan-downloaded" &&
        job.status === "queued" &&
        job.payload.path === command.path &&
        job.payload.connectionKey === command.connectionKey
    );
  return queued?.id ?? jobQueue.enqueue("scan-downloaded", command);
}

const stripTrailing = (value: string) => {
  const cleaned = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
};

/** Import only the completed output, then discover review candidates without applying them. */
export async function runDownloadedMatchDiscovery(
  job: Job & { payload: DownloadDiscoveryCommand },
  log: LogFn,
  signal?: AbortSignal
) {
  const check = () => {
    throwIfJobCancelled(job.id);
    if (signal?.aborted) throw new JobCancelled();
    if (currentMatchConnection() !== job.payload.connectionKey)
      throw new Error(
        "Kavita connection changed after this download. Retry with the original connection."
      );
  };
  check();
  const connection = getKavitaConnection();
  if (!connection.baseUrl || !connection.apiKey)
    throw new Error("Kavita is not configured");
  const client = new KavitaClient(connection.baseUrl, connection.apiKey);
  const dl = getDownloaderSettings();
  const paths = createPathTranslator(() => dl.libraryPathMappings);
  const libraries = await client.getLibraries();
  check();
  const library = await libraryContainingPath(
    libraries,
    job.payload.path,
    dl.libraryPathMappings
  );
  check();
  if (!library)
    throw new Error(
      "Could not locate the Kavita library folder for this download. Check the shared mount and library folder mappings, then retry."
    );
  rememberLibraries(job, [library]);
  jobQueue.setProgress(job.id, 0, 1);
  const isArchive = job.payload.path.toLowerCase().endsWith(".cbz");
  const outputDir = isArchive
    ? path.dirname(job.payload.path)
    : job.payload.path;
  const realpathCache = new Map<string, string>();
  const realpathAsync = async (filePath: string): Promise<string> => {
    const resolved = path.resolve(filePath);
    const hit = realpathCache.get(resolved);
    if (hit !== undefined) return hit;
    let real = resolved;
    try {
      real = await fs.realpath(resolved);
    } catch {
      /* path may not exist on this host yet */
    }
    realpathCache.set(resolved, real);
    return real;
  };
  await mapLimit(paths.hostRoots(), 16, realpathAsync);
  const targetDir = stripTrailing(await realpathAsync(outputDir));
  const targetFile = stripTrailing(await realpathAsync(job.payload.path));
  const targetFolderName = path.posix.basename(targetDir);
  const matchesFolder = async (value: string): Promise<boolean> => {
    const mapped = path.resolve(paths.toHost(value));
    const cached = realpathCache.get(mapped);
    if (cached !== undefined) return stripTrailing(cached) === targetDir;
    const pure = stripTrailing(mapped);
    // Alternate mount paths can preserve the folder name. ComicInfo grouping
    // into a differently named folder is checked against its files below.
    return (
      pure === targetDir ||
      (path.posix.basename(pure) === targetFolderName &&
        stripTrailing(await realpathAsync(mapped)) === targetDir)
    );
  };
  const normalizeFile = async (value: string): Promise<string> => {
    const mapped = paths.toHost(value);
    const pure = stripTrailing(path.resolve(mapped));
    if (pure === targetDir || pure === targetFile) return pure;
    return stripTrailing(await realpathAsync(mapped));
  };
  const hasDownloadedFile = async (seriesId: number) => {
    const chapters = await client.getChaptersBySeries(seriesId);
    check();
    for (const chapter of chapters) {
      for (const file of chapter.files ?? []) {
        if (!file.filePath) continue;
        const normPath = await normalizeFile(file.filePath);
        if (
          isArchive
            ? normPath === targetFile
            : pathContains(targetDir, normPath)
        )
          return true;
      }
    }
    return false;
  };
  const seriesName = job.payload.seriesName?.trim().toLowerCase();
  const findTargets = async (verifyArchive = false) => {
    check();
    const series = await client.getSeries(library.id);
    check();
    const targets = [];
    let archiveVerified = !verifyArchive || !isArchive;
    for (const item of series) {
      const folderMatch =
        !!item.folderPath && (await matchesFolder(item.folderPath));
      // ComicInfo.Series can group this download into a series in another folder.
      // An existing folder match also needs file evidence to end the wait early.
      const checkFiles = folderMatch
        ? !archiveVerified
        : item.name.trim().toLowerCase() === seriesName;
      const fileMatch = checkFiles && (await hasDownloadedFile(item.id));
      if (fileMatch) archiveVerified = true;
      if (folderMatch || fileMatch)
        targets.push({ ...item, libraryName: library.name });
    }
    return archiveVerified ? targets : [];
  };

  const scanPath = await paths.toKavita(outputDir);
  check();
  await client.scanFolder(library.id, scanPath);
  check();
  log("info", `Requested Kavita import of ${outputDir}`);
  const deadline = Date.now() + 20 * 60_000;
  let verifiedTargets: Awaited<ReturnType<typeof findTargets>> | undefined;
  const scanned = await waitForScan(client, {
    deadline,
    pollMs: 2_000,
    checkCancelled: check,
    signal,
    verify: async () => {
      const targets = await findTargets(true);
      if (!targets.length) return false;
      verifiedTargets = targets;
      return true;
    },
  });
  check();
  if (scanned !== "completed")
    throw new Error(
      `Kavita import ${scanned === "timed-out" ? "timed out" : "status could not be verified"}. Retry this discovery job after checking Kavita.`
    );

  // Kavita can defer the import. Keep checking for the targets until they appear.
  let targets = verifiedTargets ?? (await findTargets());
  while (!targets.length) {
    if (Date.now() >= deadline)
      throw new Error(
        "Kavita has not indexed this downloaded gallery yet. Check its library and retry this discovery job."
      );
    await sleep(Math.min(5_000, deadline - Date.now()), signal);
    targets = await findTargets();
  }
  rememberTargets(job, targets);
  // Kavita's import has settled. The job already holds every series lock.
  for (const target of targets) {
    check();
    await repairMissingCoverWithinLock(client, target, {
      log,
      signal,
      jobId: job.id,
    });
  }
  return scanMatchSuggestions({
    targets,
    checkCancelled: check,
    log,
    signal,
    progress: (current, total) => jobQueue.setProgress(job.id, current, total),
  });
}
