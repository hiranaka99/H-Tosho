import { and, eq, gt, sql } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import type { TaskUndoPage } from "../contracts/taskUndo.js";
import type { Job } from "../jobs/queue.js";
import { mapLimit } from "../lib/http.js";
import type { KavitaClient } from "../kavita/client.js";
import { parseJson } from "../contracts/guards.js";
import { archiveResourceAsync } from "../lib/mutations.js";
import { verifyArchiveSnapshot } from "../lib/cbz.js";
import {
  resolveRestoreArchiveTargets,
  isArchiveSnapshot,
} from "./metadataArchiveRestore.js";
import { coverHistory } from "./metadataCovers.js";
import {
  parseMetadataSnapshot,
  type MetadataSnapshot,
} from "../contracts/metadataHistory.js";
import {
  changedMetadataFields,
  getMetadataRestoreFieldAvailability,
  titleRestoreCapability,
} from "../contracts/metadataRestore.js";
import { prepareCoverRestores } from "./metadataCoverRestore.js";
import { getFieldPolicy } from "./fieldPolicies.js";
import { captureMetadataSnapshot } from "./metadataHistory.js";
import { currentMatchConnection } from "./matchSuggestions.js";

const matches = schema.taskMatches;
const operations = schema.metadataOperations;
const PAGE_SIZE = 20;
function applied(id: number) {
  return and(
    eq(matches.jobId, id),
    eq(matches.connectionKey, currentMatchConnection())
  );
}
export function canPreviewUndo(job: Job) {
  return (
    job.status !== "running" &&
    job.status !== "queued" &&
    !!getDb()
      .select({ id: matches.operationId })
      .from(matches)
      .where(applied(job.id))
      .get()
  );
}
/** Only read files in the current, fully indexed library folder. */
async function unchangedArchives(
  client: KavitaClient,
  current: MetadataSnapshot,
  operationId: string
) {
  const steps = schema.metadataOperationSteps;
  const recorded = getDb()
    .select({ target: steps.target, after: steps.afterJson })
    .from(steps)
    .where(eq(steps.operationId, operationId))
    .all();
  if (!recorded.length) return 0;
  try {
    const files = await resolveRestoreArchiveTargets(client, current);
    if (files.length !== recorded.length) return null;
    const targets = new Map(
      await mapLimit(
        files,
        4,
        async (file) => [await archiveResourceAsync(file), file] as const
      )
    );
    const unchanged = await mapLimit(recorded, 4, async (row) => {
      const target = targets.get(await archiveResourceAsync(row.target));
      const expected = parseJson(row.after);
      return (
        target &&
        isArchiveSnapshot(expected) &&
        (await verifyArchiveSnapshot(target, expected))
      );
    });
    return unchanged.every(Boolean) ? files.length : null;
  } catch {
    return null;
  }
}

export async function previewTaskUndo(
  client: KavitaClient,
  id: number,
  cursor: number
): Promise<TaskUndoPage | null> {
  const key = currentMatchConnection();
  const rows = getDb()
    .select({
      seriesId: matches.seriesId,
      operationId: matches.operationId,
      name: matches.name,
      beforeJson: operations.beforeJson,
      afterJson: operations.afterJson,
      // A later apply or unmatch can change identification without changing
      // any Kavita values. Use the per-series history index as well.
      superseded: sql<number>`EXISTS (
        SELECT 1 FROM metadata_operations newer
        WHERE newer.connection_key = ${matches.connectionKey}
          AND newer.series_id = ${matches.seriesId}
          AND newer.sequence > ${operations.sequence}
      )`,
    })
    .from(matches)
    .leftJoin(operations, eq(operations.id, matches.operationId))
    .where(and(applied(id), gt(matches.seriesId, cursor)))
    .orderBy(matches.seriesId)
    .limit(PAGE_SIZE + 1)
    .all();
  const items = await mapLimit(
    rows.slice(0, PAGE_SIZE),
    3,
    async ({ beforeJson, afterJson, superseded, ...base }) => {
      const { seriesId, operationId } = base;

      const skip = (skipReason: string) => ({
        ...base,
        skipReason,
        archiveCount: 0,
        fields: [],
        covers: [],
        unavailableCovers: 0,
        coverProtected: false,
      });
      if (!beforeJson)
        return skip("Metadata history no longer covers this series.");
      if (superseded) return skip("Series edited since this Task.");
      if (!afterJson) return skip("The Task's changes could not be verified.");
      try {
        const beforeSnapshot = parseMetadataSnapshot(beforeJson);
        const after = parseMetadataSnapshot(afterJson);
        const current = await captureMetadataSnapshot(client, seriesId, true);
        if (
          beforeSnapshot.series.libraryId !== after.series.libraryId ||
          beforeSnapshot.series.folderPath !== after.series.folderPath ||
          current.series.libraryId !== after.series.libraryId ||
          current.series.folderPath !== after.series.folderPath ||
          current.titleContext?.coverImageLocked !==
            after.titleContext?.coverImageLocked ||
          changedMetadataFields(after, current).length
        )
          return skip("Series edited since this Task.");
        const archiveCount = await unchangedArchives(
          client,
          current,
          operationId
        );
        if (archiveCount === null)
          return skip(
            "Archive edited since this Task or no longer verifiable."
          );
        const policy = getFieldPolicy(seriesId);
        const fields = changedMetadataFields(beforeSnapshot, after).map(
          (field) => {
            const before = beforeSnapshot.fields[field];
            const reason =
              getMetadataRestoreFieldAvailability(field, before).reason ??
              (field === "title"
                ? titleRestoreCapability(current.titleContext)
                : null);
            return {
              field,
              before,
              protected: policy.lockedFields.some((f) => f === field),
              reason,
            };
          }
        );
        const history = coverHistory(operationId);
        const checkpoints = [
          ...(history?.series ? [history.series] : []),
          ...(history?.volumes ?? []),
        ].filter(
          (c) =>
            c.changed === true || (c.changed === null && c.writeAcknowledged)
        );
        const { previews } = await prepareCoverRestores(
          client,
          current,
          beforeSnapshot,
          operationId,
          "before",
          checkpoints.map(({ kind, volumeId }) => ({ kind, volumeId })),
          [],
          null
        );
        if (previews.some((c) => c.laterEdit))
          return skip("Cover edited since this Task.");
        const covers = previews.filter((c) => c.available);
        return {
          ...base,
          skipReason: null,
          archiveCount,
          fields,
          covers,
          unavailableCovers: checkpoints.length - covers.length,
          coverProtected: policy.lockedFields.includes("cover"),
        };
      } catch {
        return skip("Could not verify the current series in Kavita.");
      }
    }
  );
  return currentMatchConnection() === key
    ? {
        items,
        nextCursor:
          rows.length > PAGE_SIZE ? rows[PAGE_SIZE - 1].seriesId : null,
      }
    : null;
}
