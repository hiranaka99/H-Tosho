import { eq } from "drizzle-orm";
import type { UndoCommand } from "../contracts/taskUndo.js";
import type { RestoreMetadataCommand } from "../contracts/metadataRestore.js";
import { getDb, schema } from "../db/index.js";
import type { KavitaClient } from "../kavita/client.js";
import { JobCancelled } from "../jobs/lifecycle.js";
import type { LogFn } from "../jobs/queue.js";
import { errMsg } from "../lib/errors.js";
import { protectedMerge } from "../merge/index.js";
import { prepareBaselineAddition } from "./libraryBaselines.js";
import { currentMatchConnection } from "./matchSuggestions.js";
import { recordHistory, restoreMatchSnapshot } from "./matchRecords.js";
import { invalidateSeriesArtists } from "./seriesArtists.js";
import {
  createMetadataRestorePreview,
  enqueueMetadataRestore,
  executeMetadataRestore,
  MetadataRestoreError,
} from "./metadataRestore.js";
import { previewTaskUndo, type UndoExecution } from "./taskUndo.js";

type Result = {
  seriesId: number;
  name: string;
  status: "restored" | "skipped" | "failed";
  reason?: string;
  fields?: string[];
  archives?: number;
  covers?: number;
  kept?: string[];
  keptCovers?: number;
};

async function restoreMatch(
  client: KavitaClient,
  jobId: number,
  command: UndoCommand,
  approval: UndoCommand["reviews"][number],
  checkCancelled: () => void
): Promise<Result> {
  const { seriesId, review, unlock } = approval;
  const base = { seriesId, name: "Series #" + seriesId };
  const skip = (reason: string): Result => ({
    ...base,
    status: "skipped",
    reason,
  });
  try {
    if (currentMatchConnection() !== command.connectionKey)
      return skip("Kavita connection changed.");
    await protectedMerge.recoverSeriesWithinLock(seriesId);
    const { installId } = await client.fetchServerInfo();
    if (!installId) return skip("Kavita installation could not be verified.");
    const execution: UndoExecution = {
      seriesId,
      installationId: installId,
      archives: [],
    };
    const page = await previewTaskUndo(
      client,
      command.sourceJobId,
      0,
      execution
    );
    const item = page?.items[0];
    if (!item)
      return skip("The original Task or match is no longer available.");
    base.name = item.name;
    if (item.skipReason) return skip(item.skipReason);
    if (!review) return skip("Skipped in the preview.");
    if (item.review !== review)
      return skip(
        "The series, protection or Kavita installation changed after preview."
      );
    const selected = item.fields.filter(
      (f) =>
        !f.reason && (!f.protected || unlock.some((field) => field === f.field))
    );
    const remote = selected.filter(
      (f) => !(item.archiveOnly && f.field === "title")
    );
    const covers =
      item.coverProtected && !unlock.includes("cover") ? [] : item.covers;
    if (covers.length && !command.acceptCoverConversion)
      return skip("Cover conversion was not approved.");
    const previous = execution.previous;
    if (!previous || !execution.libraryId)
      return skip("Could not verify the library.");
    const addToBaseline = await prepareBaselineAddition(
      client,
      execution.libraryId,
      seriesId
    );
    const undo = {
      installationId: installId,
      unlock,
      archives: selected.some((f) => f.field === "title")
        ? execution.archives
        : [],
    };
    checkCancelled();
    const plan = await createMetadataRestorePreview(
      client,
      seriesId,
      item.operationId,
      {
        snapshot: "before",
        fields: remote.map((f) => f.field),
        nativeLockFields: remote
          .filter((f) => f.before.nativeLocked !== undefined)
          .map((f) => f.field),
        covers: covers.map((c) => ({
          ...c.target,
          nativeLock: c.restoreTo.nativeLocked === null ? "preserve" : "saved",
        })),
      },
      undo
    );
    if (
      !plan.canRestore ||
      plan.fields.some((f) => !f.available || f.laterEdit) ||
      plan.covers?.some((c) => c.laterEdit)
    )
      return skip(plan.conflicts.join(", ") || "Series changed during review.");
    checkCancelled();
    let restore: RestoreMetadataCommand | undefined;
    enqueueMetadataRestore(
      seriesId,
      plan.id,
      plan.id,
      (cmd) => {
        restore = cmd;
        return jobId;
      },
      command.acceptCoverConversion,
      undo
    );
    if (!restore) throw new Error("Restore plan was not approved.");
    // Finish and verify one series before honouring a cancellation.
    const result = await executeMetadataRestore(
      client,
      restore,
      jobId,
      () => {},
      undo
    );
    getDb().transaction((tx) => {
      addToBaseline();
      tx.update(schema.metadataOperations)
        .set({ matchUndo: previous.match?.providerId ? "restored" : "cleared" })
        .where(eq(schema.metadataOperations.id, result.operationId))
        .run();
      restoreMatchSnapshot(command.connectionKey, seriesId, previous);
      recordHistory(
        seriesId,
        item.name,
        previous.match?.providerId ? "restored" : "unmatched",
        {
          undoOf: command.sourceJobId,
          undoOfOperationId: item.operationId,
          operationId: result.operationId,
        }
      );
    });
    invalidateSeriesArtists(seriesId);
    return {
      ...base,
      status: "restored",
      fields: result.restored,
      archives: result.restoredArchives,
      covers: result.restoredCovers,
      kept: item.fields
        .filter((f) => !selected.includes(f))
        .map((f) => f.field),
      keptCovers: item.unavailableCovers + item.covers.length - covers.length,
    };
  } catch (error) {
    if (error instanceof JobCancelled) throw error;
    if (error instanceof MetadataRestoreError && error.status === 409)
      return skip(error.message);
    return { ...base, status: "failed", reason: errMsg(error) };
  }
}

export async function executeTaskUndo(
  client: KavitaClient,
  jobId: number,
  command: UndoCommand,
  log: LogFn,
  checkCancelled: () => void,
  progress: (current: number, total: number) => void
) {
  const result = { restored: 0, skipped: 0, failed: 0, items: [] as Result[] };
  progress(0, command.reviews.length);
  try {
    for (const approval of command.reviews) {
      checkCancelled();
      const row = await restoreMatch(
        client,
        jobId,
        command,
        approval,
        checkCancelled
      );
      result[row.status]++;
      result.items.push(row);
      log(
        row.status === "failed" ? "error" : "info",
        row.name + " · " + row.status + (row.reason ? " · " + row.reason : "")
      );
      progress(result.items.length, command.reviews.length);
    }
    checkCancelled();
  } catch (error) {
    if (error instanceof JobCancelled)
      getDb()
        .update(schema.jobs)
        .set({ resultJson: JSON.stringify(result) })
        .where(eq(schema.jobs.id, jobId))
        .run();
    throw error;
  }
  return result;
}
