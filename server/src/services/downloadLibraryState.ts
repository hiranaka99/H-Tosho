import path from "node:path";
import { and, desc, eq, gt, inArray } from "drizzle-orm";
import type { DownloadLibraryState } from "../contracts/downloads.js";
import { getDb, schema } from "../db/index.js";
import { topicRevision, trackTopic } from "../db/revisions.js";
import { onTaskRowChange } from "../jobs/revision.js";
import { deleteOldest } from "../lib/collections.js";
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
const settled = new Map<number, ImportTarget>();
let historyRevision = 0;
onTaskRowChange((id) => settled.delete(id));

function importTargets(ids: Set<number>) {
  const revision = topicRevision("sync_history");
  if (revision !== historyRevision) {
    settled.clear();
    historyRevision = revision;
  }
  const targets = new Map<number, ImportTarget>();
  const missing: number[] = [];
  for (const id of ids) {
    const cached = settled.get(id);
    if (cached) targets.set(id, cached);
    else missing.push(id);
  }
  if (!missing.length) return targets;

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
    .where(inArray(schema.jobs.id, missing))
    .all();
  for (const job of jobs) {
    const jobId = job.id;
    if (job.status === "queued" || job.status === "running") {
      targets.set(jobId, { state: "importing", jobId });
      continue;
    }
    let target: ImportTarget;
    if (job.status === "completed") {
      const { payload } = readJobPayload(
        job.type,
        job.payloadJson,
        job.stateJson
      );
      target = {
        state: "imported",
        jobId,
        series: jobQueue.contextForPayload(payload)?.series ?? [],
      };
    } else {
      // Retrying creates a new Task with the same path. The original Task
      // may already have fallen out of the browser's polling window.
      const scanPath =
        job.type === "scan-downloaded"
          ? readField(parseJson(job.payloadJson), "path")
          : undefined;
      target = {
        state: "failed",
        ...(typeof scanPath === "string" ? { scanPath } : {}),
        jobId,
        message:
          job.status === "cancelled"
            ? "The import task was cancelled."
            : job.errorMessage,
      };
    }
    targets.set(jobId, target);
    settled.set(jobId, target);
    if (settled.size > JOB_SCAN_LIMIT) deleteOldest(settled);
  }
  return targets;
}

/** Discovery paths compare case-insensitively on Windows, exactly elsewhere. */
function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

// New scans can extend the index incrementally. A path edit or deletion
// can uncover an older attempt, so rebuild even if the row count is unchanged.
const SCAN_PATHS = "module:download_scan_paths";
trackTopic(SCAN_PATHS, [
  {
    table: "jobs",
    event: "UPDATE",
    columns: ["payload_json", "type"],
    when: "OLD.type = 'scan-downloaded' OR NEW.type = 'scan-downloaded'",
  },
  { table: "jobs", event: "DELETE", when: "OLD.type = 'scan-downloaded'" },
]);
let scanJobCache: {
  revision: number;
  pathsRevision: number;
  maxId: number;
  byPath: Map<string, number>;
} | null = null;

function getScanDownloadedJobIndex(): Map<string, number> {
  const pathsRevision = topicRevision(SCAN_PATHS);
  const revision = topicRevision("jobs:scan-downloaded", SCAN_PATHS);
  if (scanJobCache?.revision === revision) return scanJobCache.byPath;
  const previous =
    scanJobCache?.pathsRevision === pathsRevision ? scanJobCache : null;
  const byPath = previous?.byPath ?? new Map<string, number>();
  const rows = getDb()
    .select({ id: schema.jobs.id, payloadJson: schema.jobs.payloadJson })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.type, "scan-downloaded"),
        previous ? gt(schema.jobs.id, previous.maxId) : undefined
      )
    )
    .orderBy(desc(schema.jobs.id))
    .limit(JOB_SCAN_LIMIT)
    .all();
  // Apply oldest first so the newest attempt wins for each path.
  for (const row of rows.toReversed()) {
    try {
      const scanned = readField(JSON.parse(row.payloadJson), "path");
      if (typeof scanned === "string") byPath.set(pathKey(scanned), row.id);
    } catch {
      /* a malformed payload has no path to match */
    }
  }
  scanJobCache = {
    revision,
    pathsRevision,
    maxId: rows[0]?.id ?? previous?.maxId ?? 0,
    byPath,
  };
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

  // Newest import job per discovery path: a retry supersedes the older attempt.
  // Indexed incrementally, and only consulted when a task is not owned by a merge job.
  let byPath: Map<string, number> | null = null;
  const jobFor = (target: string): number | undefined => {
    byPath ??= getScanDownloadedJobIndex();
    return byPath.get(pathKey(path.resolve(target)));
  };

  const jobIdByTask = new Map<number, number>();
  for (const task of tasks) {
    const jobId =
      task.mergeJobId ??
      jobFor(
        task.mergeFolder ? path.dirname(task.outputPath) : task.outputPath
      );
    if (jobId !== undefined) jobIdByTask.set(task.id, jobId);
  }
  if (!jobIdByTask.size) return {};
  const targets = importTargets(new Set(jobIdByTask.values()));
  const allSeriesIds: number[] = [];
  for (const target of targets.values()) {
    if (target.state === "imported")
      for (const item of target.series) allSeriesIds.push(item.id);
  }

  let reviewIds: Set<number> = new Set();
  if (allSeriesIds.length) {
    try {
      reviewIds = pendingMatchSuggestionSeriesIds(allSeriesIds);
    } catch {
      reviewIds = new Set();
    }
  }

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
