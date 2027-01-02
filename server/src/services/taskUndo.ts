import { createHash } from "node:crypto";
import { providerName } from "../notify/dispatcher.js";
import { getKavitaConnection, currentConnectionKey } from "./settings.js";
import { and, eq, gt, sql } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import type { TaskUndoPage, UndoCommand } from "../contracts/taskUndo.js";
import type { Job } from "../jobs/queue.js";
import { mapLimit } from "../lib/http.js";
import type { KavitaClient } from "../kavita/client.js";
import { parseJson } from "../contracts/guards.js";
import { archiveResourceAsync } from "../lib/mutations.js";
import { validateRestoreXml } from "../lib/comicInfoRestore.js";
import { verifyArchiveSnapshot } from "../lib/cbz.js";
import {
  resolveRestoreArchiveTargets,
  isArchiveSnapshot,
  type ApprovedArchiveRestore,
} from "./metadataArchiveRestore.js";
import { writtenCoverCount } from "./metadataCovers.js";
import {
  parseMetadataSnapshot,
  type MetadataSnapshot,
} from "../contracts/metadataHistory.js";
import {
  changedMetadataFields,
  getMetadataRestoreFieldAvailability,
  titleRestoreCapability,
} from "../contracts/metadataRestore.js";
import { getFieldPolicy } from "./fieldPolicies.js";
import { captureMetadataSnapshotWithRaw } from "./metadataHistory.js";

import { matchSnapshot, previousMatch } from "./matchRecords.js";

const matches = schema.taskMatches;
const operations = schema.metadataOperations;
const PAGE_SIZE = 20;
function applied(id: number) {
  return and(
    eq(matches.jobId, id),
    eq(matches.connectionKey, currentConnectionKey())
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
): Promise<ApprovedArchiveRestore[] | null> {
  const steps = schema.metadataOperationSteps;
  const recorded = getDb()
    .select({
      id: steps.id,
      target: steps.target,
      before: steps.beforeJson,
      after: steps.afterJson,
    })
    .from(steps)
    .where(eq(steps.operationId, operationId))
    .all();
  if (!recorded.length) return [];
  const parsed = recorded.map((row) => ({
    id: row.id,
    target: row.target,
    expected: parseJson(row.after),
    before: parseJson(row.before),
  }));
  let files: string[];
  try {
    files = await resolveRestoreArchiveTargets(client, current);
  } catch (error) {
    console.warn(
      `[h-tosho] could not resolve archive targets for operation ${operationId}:`,
      error
    );
    return null;
  }
  if (files.length !== parsed.length) return null;
  const targets = new Map(
    await mapLimit(
      files,
      4,
      async (file) => [await archiveResourceAsync(file), file] as const
    )
  );
  const verified: (ApprovedArchiveRestore | null)[] = await mapLimit(
    parsed,
    4,
    async (row): Promise<ApprovedArchiveRestore | null> => {
      const target = targets.get(await archiveResourceAsync(row.target));
      if (
        !target ||
        !isArchiveSnapshot(row.expected) ||
        !isArchiveSnapshot(row.before) ||
        row.before.contentHash !== row.expected.contentHash
      )
        return null;
      let intact: boolean;
      try {
        intact = await verifyArchiveSnapshot(target, row.expected);
      } catch (error) {
        console.warn(
          `[h-tosho] could not verify archive ${target} for operation ${operationId}:`,
          error
        );
        return null;
      }
      if (!intact) return null;
      try {
        validateRestoreXml(row.before.xml);
      } catch (error) {
        console.warn(
          `[h-tosho] recorded archive XML for ${target} is no longer restorable:`,
          error
        );
        return null;
      }
      // A matching Task only rewrites Series. Restore its exact input, including
      // the absence of ComicInfo.xml when the match created it.
      return {
        sourceId: row.id,
        target,
        expected: row.expected,
        desiredXml: row.before.xml,
        mode: "title" as const,
        fields: ["Series"],
      };
    }
  );
  if (verified.some((item) => item === null)) return null;
  return verified.filter(
    (item): item is ApprovedArchiveRestore => item !== null
  );
}

export function reviewedAll(id: number, reviews: UndoCommand["reviews"]) {
  const rows = getDb()
    .select({ seriesId: matches.seriesId })
    .from(matches)
    .where(applied(id))
    .orderBy(matches.seriesId)
    .all();
  return (
    rows.length === reviews.length &&
    rows.every((row, index) => row.seriesId === reviews[index].seriesId) &&
    reviews.some((r) => r.review)
  );
}

export interface UndoExecution {
  seriesId: number;
  installationId: string;
  archives: ApprovedArchiveRestore[];
  libraryId?: number;
  previous?: ReturnType<typeof previousMatch>;
}

export async function previewTaskUndo(
  client: KavitaClient,
  id: number,
  cursor: number,
  execution?: UndoExecution
): Promise<TaskUndoPage | null> {
  const key = currentConnectionKey();
  const installationId =
    execution?.installationId ??
    (await client.fetchServerInfo().catch(() => null))?.installId;
  const configured = getKavitaConnection().installId;
  const rows = getDb()
    .select({
      seriesId: matches.seriesId,
      operationId: matches.operationId,
      name: matches.name,
      matchBefore: operations.matchBeforeJson,
      matchAfter: operations.matchAfterJson,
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
    .where(
      and(
        applied(id),
        execution
          ? eq(matches.seriesId, execution.seriesId)
          : gt(matches.seriesId, cursor)
      )
    )
    .orderBy(matches.seriesId)
    .limit(PAGE_SIZE + 1)
    .all();
  const items = await mapLimit(
    rows.slice(0, PAGE_SIZE),
    3,
    async ({
      beforeJson,
      afterJson,
      superseded,
      matchBefore,
      matchAfter,
      ...base
    }) => {
      const { seriesId, operationId } = base;

      const skip = (skipReason: string) => ({
        ...base,
        review: null,
        skipReason,
        archiveCount: 0,
        fields: [],
        keptCovers: 0,
      });
      if (!beforeJson)
        return skip("Metadata history no longer covers this series.");
      if (superseded) return skip("Series edited since this Task.");
      if (!afterJson) return skip("The Task's changes could not be verified.");
      if (!matchBefore || !matchAfter)
        return skip("The earlier match was not recorded.");
      if (matchAfter !== matchSnapshot(key, seriesId))
        return skip("Match edited since this Task.");
      const previous = previousMatch(matchBefore, seriesId);
      if (execution) execution.previous = previous;
      const beforeSnapshot = parseMetadataSnapshot(beforeJson);
      const after = parseMetadataSnapshot(afterJson);
      if (
        !installationId ||
        !(beforeSnapshot.installationId || configured) ||
        [configured, beforeSnapshot.installationId, after.installationId].some(
          (saved) => saved && saved !== installationId
        )
      )
        return skip("Kavita installation changed or could not be verified.");
      let current: MetadataSnapshot;
      let series: Awaited<
        ReturnType<typeof captureMetadataSnapshotWithRaw>
      >["series"];
      try {
        ({ snapshot: current, series } = await captureMetadataSnapshotWithRaw(
          client,
          seriesId,
          true
        ));
      } catch (error) {
        console.warn(
          `[h-tosho] could not verify Kavita series ${seriesId} for Task ${id}:`,
          error
        );
        return skip("Could not verify the current series in Kavita.");
      }
      if (
        beforeSnapshot.series.libraryId !== after.series.libraryId ||
        beforeSnapshot.series.folderPath !== after.series.folderPath ||
        current.series.libraryId !== after.series.libraryId ||
        current.series.folderPath !== after.series.folderPath ||
        (after.titleContext?.coverFingerprint !== undefined &&
          after.titleContext.coverFingerprint !==
            current.titleContext?.coverFingerprint) ||
        current.titleContext?.coverImageLocked !==
          after.titleContext?.coverImageLocked ||
        changedMetadataFields(after, current).length
      )
        return skip("Series edited since this Task.");
      const archives = await unchangedArchives(client, current, operationId);
      if (archives === null)
        return skip("Archive edited since this Task or no longer verifiable.");
      const archiveCount = archives.length;
      if (execution) {
        execution.archives = archives;
        execution.libraryId = current.series.libraryId;
      }
      const policy = getFieldPolicy(seriesId);
      const changed = changedMetadataFields(beforeSnapshot, after);
      // Kavita can reject the rename after ComicInfo was already rewritten.
      const archiveOnly =
        !changed.includes("title") &&
        archives.some((a) => a.desiredXml !== a.expected.xml);
      if (archiveOnly) changed.push("title");
      const fields = changed.map((field) => {
        const before = beforeSnapshot.fields[field];
        const reason =
          field === "title" && archiveOnly
            ? null
            : (getMetadataRestoreFieldAvailability(field, before).reason ??
              (field === "title"
                ? archiveCount || before.value === after.fields.title.value
                  ? titleRestoreCapability(current.titleContext)
                  : "No recorded archives to pair with this title."
                : null));
        return {
          field,
          before,
          protected: policy.lockedFields.some((f) => f === field),
          reason,
        };
      });
      const item = {
        ...base,
        matchAction: previous.match?.providerId
          ? `Restore the previous ${providerName(previous.match.providerId)} match${previous.match.providerSeriesId ? ` (${previous.match.providerSeriesId})` : ""}.`
          : "Clear the new match.",
        skipReason: null,
        archiveCount,
        archiveOnly,
        fields,
        keptCovers: writtenCoverCount(operationId),
      };
      // Bind the review to the installation and the visible restore options.
      const review = createHash("sha256")
        .update(
          JSON.stringify([
            id,
            installationId,
            series.coverImage,
            item,
            policy.revision,
            matchBefore,
            matchAfter,
          ])
        )
        .digest("hex");
      return { ...item, review };
    }
  );
  return currentConnectionKey() === key
    ? {
        items,
        nextCursor:
          rows.length > PAGE_SIZE ? rows[PAGE_SIZE - 1].seriesId : null,
      }
    : null;
}
