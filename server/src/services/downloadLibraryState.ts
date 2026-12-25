import path from "node:path";
import { desc, eq, inArray } from "drizzle-orm";
import type { DownloadLibraryState } from "../contracts/downloads.js";
import { getDb, schema } from "../db/index.js";
import { topicRevision } from "../db/revisions.js";
import { jobQueue } from "../jobs/queue.js";
import { readJobPayload } from "../jobs/storage.js";
import { pendingMatchSuggestionSeriesIds } from "./matchSuggestions.js";
import { parseJson, readField } from "../contracts/guards.js";

/** Recent import jobs are enough: older downloads settled long ago and keep their newest job. */
const JOB_SCAN_LIMIT = 2000;

// Review status is independent of the import Task and is always read fresh.
type ImportTarget =
  | Omit<Extract<DownloadLibraryState, { state: "imported" }>, "review">
  | Exclude<DownloadLibraryState, { state: "imported" }>;

function importTargets(ids: number[]): Map<number, ImportTarget> {
  const targets = new Map<number, ImportTarget>();
  const jobs = getDb()
    .select({
      id: schema.jobs.id,
      type: schema.jobs.type,
      status: schema.jobs.status,
      errorMessage: schema.jobs.errorMessage,
      payloadJson: schema.jobs.payloadJson,
      stateJson: schema.jobs.stateJson,
    })
    .from(schema.jobs)
    .where(inArray(schema.jobs.id, ids))
    .all();
  for (const job of jobs) {
    const jobId = job.id;
    if (job.status === "queued" || job.status === "running") {
      targets.set(jobId, { state: "importing", jobId });
      continue;
    }
    if (job.status === "completed") {
      const { payload } = readJobPayload(
        job.type,
        job.payloadJson,
        job.stateJson
      );
      targets.set(jobId, {
        state: "imported",
        jobId,
        series: jobQueue.contextForPayload(payload)?.series ?? [],
      });
      continue;
    }
    // Retrying creates a new Task with the same path. The original Task
    // may already have fallen out of the browser's polling window.
    const scanPath =
      job.type === "scan-downloaded"
        ? readField(parseJson(job.payloadJson), "path")
        : undefined;
    targets.set(jobId, {
      state: "failed",
      ...(typeof scanPath === "string" ? { scanPath } : {}),
      jobId,
      message:
        job.status === "cancelled"
          ? "The import task was cancelled."
          : job.errorMessage,
    });
  }
  return targets;
}

/** Discovery paths compare case-insensitively on Windows, exactly elsewhere. */
function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/** The newest import Task per discovery path, read again whenever one is written. */
let scanIndex: { revision: number; byPath: Map<string, number> } | null = null;

function scanJobsByPath(): Map<string, number> {
  const revision = topicRevision("jobs:scan-downloaded");
  if (scanIndex?.revision === revision) return scanIndex.byPath;
  const rows = getDb()
    .select({ id: schema.jobs.id, payloadJson: schema.jobs.payloadJson })
    .from(schema.jobs)
    .where(eq(schema.jobs.type, "scan-downloaded"))
    .orderBy(desc(schema.jobs.id))
    .limit(JOB_SCAN_LIMIT)
    .all();
  const byPath = new Map<string, number>();
  // Oldest first, so the newest attempt wins for each path.
  for (const { id, payloadJson } of rows.toReversed()) {
    const scanned = readField(parseJson(payloadJson), "path");
    if (typeof scanned === "string") byPath.set(pathKey(scanned), id);
  }
  scanIndex = { revision, byPath };
  return byPath;
}

/**
 * Where each completed download stands in Kavita, read from the import task
 * that the download queued (`scan-downloaded`, or the `merge-series` task that
 * owns a merged batch). A download with no import task (Kavita not connected,
 * or history older than the task log) is simply absent from the result.
 */
export function downloadLibraryStates(
  taskIds: number[]
): Record<number, DownloadLibraryState> {
  const ids = [
    ...new Set(taskIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
  ].slice(0, 200);
  if (!ids.length) return {};
  const db = getDb();
  const tasks = db
    .select({
      id: schema.downloadQueue.id,
      status: schema.downloadQueue.status,
      outputPath: schema.downloadQueue.outputPath,
      mergeFolder: schema.downloadQueue.mergeFolder,
      mergeJobId: schema.downloadQueue.mergeJobId,
    })
    .from(schema.downloadQueue)
    .where(inArray(schema.downloadQueue.id, ids))
    .all()
    .flatMap(({ outputPath, ...task }) =>
      task.status === "completed" && outputPath ? [{ ...task, outputPath }] : []
    );
  if (!tasks.length) return {};

  const jobIdByTask = new Map<number, number>();
  for (const task of tasks) {
    const jobId =
      task.mergeJobId ??
      scanJobsByPath().get(
        pathKey(
          path.resolve(
            task.mergeFolder ? path.dirname(task.outputPath) : task.outputPath
          )
        )
      );
    if (jobId !== undefined) jobIdByTask.set(task.id, jobId);
  }
  if (!jobIdByTask.size) return {};
  const targets = importTargets([...new Set(jobIdByTask.values())]);
  const allSeriesIds: number[] = [];
  for (const target of targets.values()) {
    if (target.state === "imported")
      for (const item of target.series) allSeriesIds.push(item.id);
  }

  const reviewIds = pendingMatchSuggestionSeriesIds(allSeriesIds);

  const result: Record<number, DownloadLibraryState> = {};
  for (const [taskId, jobId] of jobIdByTask) {
    const target = targets.get(jobId);
    if (!target) continue;
    result[taskId] =
      target.state === "imported"
        ? {
            ...target,
            review: target.series.some((item) => reviewIds.has(item.id)),
          }
        : target;
  }
  return result;
}
