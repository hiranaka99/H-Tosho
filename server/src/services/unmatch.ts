import { desc, eq } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import type { KavitaClient } from "../kavita/client.js";
import { buildSeriesPayload } from "./sync.js";
import { invalidateSeriesArtists } from "./seriesArtists.js";
import { libraryMutations } from "../lib/mutations.js";
import { getFieldPolicy } from "./fieldPolicies.js";
import { EXCLUDABLE_FIELDS } from "../contracts/metadata.js";
import {
  captureMetadataHistoryBefore,
  withMetadataHistory,
  type MetadataHistoryBefore,
} from "./metadataHistory.js";
import { APPLY_ACTIONS } from "./appliedCover.js";
import { protectedMerge } from "../merge/index.js";
import { parseStoredSeriesMetadata } from "../providers/storedMetadata.js";
import { parseJsonRecord } from "../contracts/guards.js";
import type { SeriesMetadata } from "../providers/types.js";
import type { UnmatchResult } from "../contracts/unmatch.js";
import { repairMissingCoverWithinLock } from "./coverRepairWithinLock.js";

/**
 * The payload fields a match without sync history counts as having written:
 * older versions deleted that history after 90 days. H-Tosho locks what it
 * writes, so a field Kavita has unlocked is not its own. Removal then clears
 * only values that still equal the saved ones.
 */
function lockedPayloadFields(
  metadata: SeriesMetadata,
  { fields }: MetadataHistoryBefore["snapshot"]
): string[] {
  const payload = buildSeriesPayload(metadata);
  return Object.entries(EXCLUDABLE_FIELDS)
    .filter(
      ([field, key]) =>
        payload[key] !== undefined && fields[field]?.nativeLocked !== false
    )
    .map(([, key]) => key);
}

/**
 * Remove a series' match and what its syncs applied, then repair the series
 * cover so the unmatch never leaves it coverless.
 */
export function removeSeriesMatch(
  client: KavitaClient,
  seriesId: number
): Promise<UnmatchResult> {
  return libraryMutations.run([`series:${seriesId}`], async () => {
    await protectedMerge.recoverSeriesWithinLock(seriesId);
    if (
      !getDb()
        .select({ id: schema.seriesMatches.id })
        .from(schema.seriesMatches)
        .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
        .get()
    )
      return { removed: false };
    const before = await captureMetadataHistoryBefore(client, seriesId);
    const { removed, name } = await withMetadataHistory(
      client,
      seriesId,
      "unmatch",
      {},
      async (journal) => {
        const series = await client.getSeriesById(seriesId);
        const db = getDb();
        const row = db
          .select()
          .from(schema.seriesMatches)
          .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
          .get();
        if (row) {
          const history = db
            .select()
            .from(schema.syncHistory)
            .where(eq(schema.syncHistory.kavitaSeriesId, seriesId))
            .orderBy(desc(schema.syncHistory.id))
            .all();
          const boundary = history.findIndex(
            (entry) => entry.action === "unmatched"
          );
          const recent = (
            boundary < 0 ? history : history.slice(0, boundary)
          ).map(({ action, detailsJson }) => ({
            action,
            details: parseJsonRecord(detailsJson),
          }));
          // The event stays visible in history, but a reverted replacement
          // can no longer authorize clearing the previous match's fields.
          const undone = new Set(
            recent.flatMap(({ details }) =>
              typeof details?.undoOfOperationId === "string"
                ? [details.undoOfOperationId]
                : []
            )
          );
          const standing = recent.filter(
            ({ details }) =>
              typeof details?.operationId !== "string" ||
              !undone.has(details.operationId)
          );
          const details = standing.map((entry) => entry.details);
          const unrecorded = !standing.some(({ action }) =>
            APPLY_ACTIONS.has(action)
          );
          const metadata = parseStoredSeriesMetadata(row.metadataJson);
          const protectedFields = getFieldPolicy(seriesId).lockedFields;
          const protectedPayloadKeys = new Set<string>(
            protectedFields.map((field) =>
              field === "cover" ? "cover" : EXCLUDABLE_FIELDS[field]
            )
          );
          const pushed = [
            ...new Set(
              unrecorded
                ? metadata
                  ? lockedPayloadFields(metadata, before.snapshot)
                  : []
                : details.flatMap((entry) =>
                    Array.isArray(entry?.pushed)
                      ? entry.pushed.filter(
                          (field): field is string => typeof field === "string"
                        )
                      : []
                  )
            ),
          ].filter((field) => !protectedPayloadKeys.has(field));
          const coverUpdated =
            !protectedFields.includes("cover") &&
            (unrecorded
              ? Boolean(metadata?.coverUrl) &&
                before.snapshot.titleContext?.coverImageLocked === true
              : details.some((entry) => entry?.coverUpdated === true));
          const volumeCoversUpdated =
            !protectedFields.includes("cover") &&
            (unrecorded
              ? Boolean(metadata?.volumeCovers?.length)
              : details.some(
                  (entry) =>
                    typeof entry?.volumeCoversUpdated === "number" &&
                    entry.volumeCoversUpdated > 0
                ));
          const volumeCoverIds: number[] = [];
          if (volumeCoversUpdated) {
            const volumes = await client.getVolumes(seriesId);
            const ids = new Set(
              details.flatMap((entry) =>
                Array.isArray(entry?.volumeCoverIds)
                  ? entry.volumeCoverIds.filter(
                      (id): id is number =>
                        typeof id === "number" && Number.isSafeInteger(id)
                    )
                  : []
              )
            );
            // Legacy count-only history limits resets to saved provider volume numbers.
            const legacy = details.some(
              (entry) =>
                Number(entry?.volumeCoversUpdated) > 0 &&
                !Array.isArray(entry?.volumeCoverIds)
            );
            for (const volume of volumes)
              if (
                ids.has(volume.id) ||
                ((legacy || (unrecorded && volume.coverImageLocked)) &&
                  metadata?.volumeCovers?.some(
                    (cover) => cover.number === volume.number
                  ))
              )
                volumeCoverIds.push(volume.id);
          }
          if (metadata && pushed.length > 0)
            await client.removeSeriesMetadata(
              seriesId,
              buildSeriesPayload(metadata),
              pushed
            );
          if (coverUpdated) {
            journal.beginCoverWrite({ kind: "series" }, false);
            await client.resetSeriesCover(seriesId);
            journal.acknowledgeCoverWrite({ kind: "series" });
          }
          for (const volumeId of volumeCoverIds) {
            journal.beginCoverWrite({ kind: "volume", volumeId }, false);
            await client.resetVolumeCover(volumeId);
            journal.acknowledgeCoverWrite({ kind: "volume", volumeId });
          }
          await client.scanSeries(series.libraryId, seriesId);

          db.transaction(() => {
            db.delete(schema.seriesMatches)
              .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
              .run();
            db.insert(schema.syncHistory)
              .values({
                kavitaSeriesId: seriesId,
                seriesTitle: series.name,
                action: "unmatched",
                detailsJson: JSON.stringify({
                  providerId: row.providerId,
                  matchScore: row.matchScore,
                  removedFields: pushed,
                  preservedFields: protectedFields,
                  coverReset: coverUpdated,
                  volumeCoversReset: volumeCoverIds.length > 0,
                }),
              })
              .run();
          });
          invalidateSeriesArtists(seriesId);
        }
        return { removed: !!row, name: series.name };
      },
      undefined,
      before
    );
    if (!removed) return { removed };
    // The repair records its own history entry, so it runs after the unmatch's.
    const coverRepair = await repairMissingCoverWithinLock(
      client,
      { id: seriesId, name },
      {
        log: (level, message) => {
          if (level === "warn") console.warn(`[unmatch] ${message}`);
        },
      }
    );
    return { removed, coverRepair };
  });
}
