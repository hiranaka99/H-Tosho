import { and, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { downloadQueue } from "../downloader/engine.js";
import { registerDownloadPublicationGuard } from "../downloader/publishGuard.js";
import { registerJobLifecycleHook } from "../jobs/lifecycle.js";
import { KavitaClient } from "../kavita/client.js";
import {
  coverRepairFailed,
  repairMissingCoverWithinLock,
} from "../services/coverRepairWithinLock.js";
import { queueDownloadedMatchDiscovery } from "../services/downloadDiscovery.js";
import {
  findDuplicateReports,
  invalidateDuplicateArchive,
  prepareDuplicateCheck,
} from "../services/galleryDuplicates.js";
import {
  currentConnectionKey,
  getKavitaConnection,
} from "../services/settings.js";
import {
  createProtectedMerge,
  type KavitaMergePort,
  type MergeCoverPort,
  type KavitaMergeSession,
  type MergeLibraryIndexPort,
  type MergeDownloadPort,
} from "./protectedMerge.js";
import { kavitaConnectionKey } from "../kavita/connectionKey.js";

export { createProtectedMerge, ProtectedMergeError } from "./protectedMerge.js";
export type * from "./types.js";

/** Production HTTP adapter over live Kavita connection settings. */
function createHttpKavitaMergeAdapter(): KavitaMergePort {
  return {
    connectionKey: currentConnectionKey,
    current: (): KavitaMergeSession | null => {
      const conn = getKavitaConnection();
      if (!conn.baseUrl || !conn.apiKey) return null;
      return Object.assign(new KavitaClient(conn.baseUrl, conn.apiKey), {
        connectionKey: kavitaConnectionKey(conn.baseUrl),
      });
    },
  };
}

/** Live-connection cover repair; the merge calls it while holding every series lock. */
const productionCovers: MergeCoverPort = {
  repairMissingCoverWithinLock: async (series, options) => {
    const conn = getKavitaConnection();
    if (!conn.baseUrl || !conn.apiKey)
      return coverRepairFailed(series, "Kavita is not configured", options);
    return repairMissingCoverWithinLock(
      new KavitaClient(conn.baseUrl, conn.apiKey),
      series,
      options
    );
  },
};

/** The download rows a merge claims and moves; tests run these too. */
export const mergeDownloadLinks: Pick<
  MergeDownloadPort,
  "attachToMergeJob" | "reassignMergeJob" | "markOutputPublished"
> = {
  attachToMergeJob: (downloadIds, mergeJobId) => {
    if (!downloadIds.length) return;
    getDb()
      .update(schema.downloadQueue)
      .set({ mergeJobId })
      .where(inArray(schema.downloadQueue.id, [...downloadIds]))
      .run();
  },
  reassignMergeJob: (downloadId, fromMergeJobId, toMergeJobId) => {
    getDb()
      .update(schema.downloadQueue)
      .set({ mergeJobId: toMergeJobId })
      .where(
        and(
          eq(schema.downloadQueue.id, downloadId),
          eq(schema.downloadQueue.mergeJobId, fromMergeJobId)
        )
      )
      .run();
  },
  markOutputPublished: (oldPath, newPath) => {
    getDb()
      .update(schema.downloadQueue)
      .set({ outputPath: newPath, mergeJobId: null })
      .where(eq(schema.downloadQueue.outputPath, oldPath))
      .run();
  },
};

/** Lazy closures avoid circular module-init coupling with `downloader/engine.ts`. */
const productionDownloads: MergeDownloadPort = {
  get: (id) => downloadQueue.get(id),
  findActive: (source, galleryId) =>
    downloadQueue.findActive(source, galleryId),
  findCompleted: (source, galleryId) =>
    downloadQueue.findCompleted(source, galleryId),
  hasPendingRetry: (id) => downloadQueue.hasPendingRetry(id),
  isRunning: (id) => downloadQueue.isRunning(id),
  enqueueForMerge: (plan) =>
    downloadQueue.enqueue(
      plan.source,
      plan.galleryId,
      plan.title,
      "cbz",
      undefined,
      plan.chapter,
      0,
      plan.mergeJobId,
      plan.url
    ),
  retry: (id, signal) => downloadQueue.retry(id, signal),
  cancel: (id) => downloadQueue.cancel(id),
  cancelByMergeJob: (mergeJobId) => {
    for (const task of getDb()
      .select({ id: schema.downloadQueue.id })
      .from(schema.downloadQueue)
      .where(eq(schema.downloadQueue.mergeJobId, mergeJobId))
      .all()) {
      downloadQueue.cancel(task.id);
    }
  },
  ...mergeDownloadLinks,
  subscribe: (listener) => downloadQueue.subscribe((task) => listener(task)),
  subscribeRemovals: (listener) => downloadQueue.subscribeRemovals(listener),
};

const productionLibraryIndex: MergeLibraryIndexPort = {
  checkDownloadDuplicates: async (plans, sourceFiles) => {
    const identities = await prepareDuplicateCheck(plans);
    const check = await findDuplicateReports(identities, sourceFiles);
    return new Set(
      check.reports
        .filter((report) => report.matches.length)
        .map((report) => `${report.source}:${report.galleryId}`)
    );
  },
  invalidateDuplicateArchive,
  queueMatchDiscovery: queueDownloadedMatchDiscovery,
};

/** Default wired Protected Merge module for server runtime callers. */
export const protectedMerge = createProtectedMerge({
  kavita: createHttpKavitaMergeAdapter(),
  downloads: productionDownloads,
  covers: productionCovers,
  libraryIndex: productionLibraryIndex,
});

registerJobLifecycleHook("merge-series", protectedMerge.jobLifecycleHook);
registerDownloadPublicationGuard((target, commit, signal) =>
  protectedMerge.guardDownloadPublication(target, commit, signal)
);
