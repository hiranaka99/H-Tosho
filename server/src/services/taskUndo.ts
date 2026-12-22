import { createHash } from "node:crypto";
import { providerName } from "../notify/dispatcher.js";
import { getKavitaConnection } from "./settings.js";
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
import { captureMetadataSnapshotWithRaw } from "./metadataHistory.js";
import { currentMatchConnection } from "./matchSuggestions.js";

import { matchSnapshot, previousMatch } from "./matchRecords.js";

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
      const before = parseJson(row.before);
      if (
        !target ||
        !isArchiveSnapshot(expected) ||
        !isArchiveSnapshot(before) ||
        before.contentHash !== expected.contentHash ||
        !(await verifyArchiveSnapshot(target, expected))
      )
        throw new Error("Unverified archive");
      validateRestoreXml(before.xml);
      // A matching Task only rewrites Series. Restore its exact input, including
      // the absence of ComicInfo.xml when the match created it.
      return {
        sourceId: row.id,
        target,
        expected,
        desiredXml: before.xml,
        mode: "title" as const,
        fields: ["Series"],
      };
    });
    return unchanged;
  } catch {
    return null;
  }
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
  const key = currentMatchConnection();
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
        covers: [],
        unavailableCovers: 0,
        coverProtected: false,
      });
      if (!beforeJson)
        return skip("Metadata history no longer covers this series.");
      if (superseded) return skip("Series edited since this Task.");
      if (!afterJson) return skip("The Task's changes could not be verified.");
      try {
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
          [
            configured,
            beforeSnapshot.installationId,
            after.installationId,
          ].some((saved) => saved && saved !== installationId)
        )
          return skip("Kavita installation changed or could not be verified.");
        const { snapshot: current, series } =
          await captureMetadataSnapshotWithRaw(client, seriesId, true);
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
          return skip(
            "Archive edited since this Task or no longer verifiable."
          );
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
        const item = {
          ...base,
          matchAction: previous.match?.providerId
            ? `Restore the previous ${providerName(previous.match.providerId)} match${previous.match.providerSeriesId ? ` (${previous.match.providerSeriesId})` : ""}.`
            : "Clear the new match.",
          skipReason: null,
          archiveCount,
          archiveOnly,
          fields,
          covers,
          unavailableCovers: checkpoints.length - covers.length,
          coverProtected: policy.lockedFields.includes("cover"),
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
