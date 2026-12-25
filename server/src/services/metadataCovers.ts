import { and, count, eq } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";

/**
 * Which covers an operation wrote in Kavita. `kavitaLocks.ts` uses it to tell
 * H-Tosho's own cover locks from the user's, and `appliedCover.ts` to tell
 * which operation set the current cover.
 */
export type CoverTarget =
  { kind: "series" } | { kind: "volume"; volumeId: number };

/** Record a cover write that is about to be sent to Kavita. */
export function beginCoverWrite(
  operationId: string,
  target: CoverTarget,
  lock: boolean
): void {
  const write = { requestedLock: lock, writeAcknowledged: false };
  const values = { operationId, status: "not-captured", ...write };
  if (target.kind === "series")
    getDb()
      .insert(schema.metadataSeriesCovers)
      .values(values)
      .onConflictDoUpdate({
        target: schema.metadataSeriesCovers.operationId,
        set: write,
      })
      .run();
  else
    getDb()
      .insert(schema.metadataVolumeCovers)
      .values({
        ...values,
        volumeId: target.volumeId,
        name: `Volume #${target.volumeId}`,
      })
      .onConflictDoUpdate({
        target: [
          schema.metadataVolumeCovers.operationId,
          schema.metadataVolumeCovers.volumeId,
        ],
        set: write,
      })
      .run();
}

/** Kavita accepted the write. */
export function acknowledgeCoverWrite(
  operationId: string,
  target: CoverTarget
): void {
  const { metadataSeriesCovers: series, metadataVolumeCovers: volumes } =
    schema;
  if (target.kind === "series")
    getDb()
      .update(series)
      .set({ writeAcknowledged: true })
      .where(eq(series.operationId, operationId))
      .run();
  else
    getDb()
      .update(volumes)
      .set({ writeAcknowledged: true })
      .where(
        and(
          eq(volumes.operationId, operationId),
          eq(volumes.volumeId, target.volumeId)
        )
      )
      .run();
}

/** How many series and volume covers the operation wrote. */
export function writtenCoverCount(operationId: string): number {
  let written = 0;
  for (const covers of [
    schema.metadataSeriesCovers,
    schema.metadataVolumeCovers,
  ])
    written +=
      getDb()
        .select({ written: count() })
        .from(covers)
        .where(
          and(
            eq(covers.operationId, operationId),
            eq(covers.writeAcknowledged, true)
          )
        )
        .get()?.written ?? 0;
  return written;
}
