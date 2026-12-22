import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import {
  PROTECTABLE_FIELDS,
  type ProtectedField,
} from "../contracts/metadata.js";
import {
  parseFieldList,
  parseMetadataSnapshot,
} from "../contracts/metadataHistory.js";
import type { KavitaVolume } from "../kavita/types.js";
import type { MetadataHistoryBefore } from "./metadataHistory.js";

/** The locks an automatic apply keeps because the user set them in Kavita. */
export interface UserLocks {
  fields: ProtectedField[];
  /** The ids of the volumes whose own cover the user locked. */
  volumeCovers: (volumes: readonly KavitaVolume[]) => ReadonlySet<number>;
}

/**
 * H-Tosho also locks what it writes, and Kavita doesn't say who set a lock. So
 * a lock is the user's unless the Metadata history shows that H-Tosho wrote the
 * field since the series was last unmatched. Only a retry of the recorded
 * Apply & Sync inherits the user's selection when the write failed.
 * Call it before the apply starts its own history entry.
 */
export function userLocks(
  { connectionKey, snapshot }: MetadataHistoryBefore,
  retryRecordedMatch = false
): UserLocks {
  const applies = appliesSinceUnmatch(connectionKey, snapshot.series.id);
  if (applies === "unrecorded")
    return { fields: [], volumeCovers: () => new Set() };
  const latest = applies[0];
  const retry =
    retryRecordedMatch && latest?.origin === "provider-apply"
      ? latest.id
      : undefined;
  const applied = appliedFields(applies, retry);
  return {
    fields: PROTECTABLE_FIELDS.filter(
      (field) =>
        !applied.has(field) &&
        (field === "cover"
          ? snapshot.titleContext?.coverImageLocked === true
          : snapshot.fields[field]?.nativeLocked === true)
    ),
    volumeCovers: (volumes) => {
      const locked = volumes.filter((volume) => volume.coverImageLocked);
      if (!locked.length) return new Set();
      const written = appliedVolumeCovers(applies, retry);
      return new Set(
        locked.map(({ id }) => id).filter((id) => !written.has(id))
      );
    },
  };
}

type Applies = Exclude<ReturnType<typeof appliesSinceUnmatch>, "unrecorded">;

/**
 * The series' applies since it was last unmatched, newest first. "unrecorded":
 * its match was applied before H-Tosho kept Metadata history.
 */
function appliesSinceUnmatch(connectionKey: string, seriesId: number) {
  const db = getDb();
  const ops = schema.metadataOperations;
  const covers = schema.metadataSeriesCovers;
  const history = db
    .select({
      id: ops.id,
      origin: ops.origin,
      matchUndo: ops.matchUndo,
      restoredFrom: ops.restoredFromOperationId,
      status: ops.status,
      fieldsJson: ops.fieldsJson,
      changedFieldsJson: ops.changedFieldsJson,
      afterJson: ops.afterJson,
      coverWritten: covers.writeAcknowledged,
    })
    .from(ops)
    .leftJoin(covers, eq(covers.operationId, ops.id))
    .where(
      and(
        eq(ops.connectionKey, connectionKey),
        eq(ops.seriesId, seriesId),
        inArray(ops.origin, [
          "provider-apply",
          "automatic-sync",
          "unmatch",
          "metadata-restore",
        ])
      )
    )
    .orderBy(desc(ops.sequence))
    .all();
  // An unmatch that got through took back what was applied before it.
  const unmatched = history.findIndex(
    ({ origin, status, matchUndo }) =>
      matchUndo === "cleared" ||
      (origin === "unmatch" &&
        (status === "completed" || status === "unverified"))
  );
  const recent = unmatched < 0 ? history : history.slice(0, unmatched);
  const undone = new Set(
    recent
      .filter((row) => row.matchUndo === "restored")
      .map((row) => row.restoredFrom)
  );
  const applies = recent.filter(
    ({ origin, id }) =>
      (origin === "provider-apply" || origin === "automatic-sync") &&
      !undone.has(id)
  );
  if (applies.length) return applies;
  const match = db
    .select({ status: schema.seriesMatches.status })
    .from(schema.seriesMatches)
    .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
    .get();
  return match?.status === "matched" ? "unrecorded" : [];
}

/** The fields H-Tosho wrote in these applies, or the user chose to write. */
function appliedFields(applies: Applies, retry?: string): Set<string> {
  const applied = new Set<string>();
  for (const apply of applies) {
    const requested = parseFieldList(apply.fieldsJson);
    if (apply.id === retry) {
      for (const field of requested) applied.add(field);
      continue;
    }
    if (apply.coverWritten) applied.add("cover");
    if (!apply.afterJson) continue;
    // A write that Kavita refused leaves the field as it was.
    const after = parseMetadataSnapshot(apply.afterJson);
    const changed = parseFieldList(apply.changedFieldsJson);
    for (const field of requested)
      if (
        after.fields[field]?.nativeLocked === true &&
        (apply.status === "completed" || changed.includes(field))
      )
        applied.add(field);
  }
  return applied;
}

/** The volumes whose cover these applies wrote, or the user chose to write. */
function appliedVolumeCovers(applies: Applies, retry?: string): Set<number> {
  const covers = schema.metadataVolumeCovers;
  return new Set(
    getDb()
      .select({
        operationId: covers.operationId,
        volumeId: covers.volumeId,
        written: covers.writeAcknowledged,
      })
      .from(covers)
      .where(
        inArray(
          covers.operationId,
          applies.map(({ id }) => id)
        )
      )
      .all()
      .filter((row) => row.written || row.operationId === retry)
      .map((row) => row.volumeId)
  );
}
