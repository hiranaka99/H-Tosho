import { and, eq, sql } from "drizzle-orm";
import type { JobExecutionState, JobPayload } from "../contracts/jobs.js";
import type { MergeProtectionState } from "../contracts/mergeProtection.js";
import { isProtectedField } from "../contracts/metadata.js";
import { getDb, schema } from "../db/index.js";
import { topicRevision, trackTopic } from "../db/revisions.js";
import type { Job } from "../jobs/queue.js";
import {
  readJobPayload,
  readStateObject,
  type JobStateHydration,
} from "../jobs/storage.js";
import {
  arrayOf,
  isNonNegativeInteger,
  isNumber,
  isPositiveId,
  isRecord,
  isString,
  isStringArray,
  isStringRecord,
  literal,
  objectOf,
  optional,
  recordOf,
  type Guard,
} from "../contracts/guards.js";

const protectedFields = arrayOf(isProtectedField);
const isSha256: Guard<string> = (value): value is string =>
  isString(value) && /^[a-f0-9]{64}$/.test(value);

export type MergeStateUpdate = Pick<
  JobPayload,
  "mergeDownloadIds" | "sourceFiles" | "chapters" | "mergeProtection"
>;

/** Retained Protected Merge evidence, with every field the merge relies on checked. */
const isMergeProtectionState: Guard<MergeProtectionState> = objectOf({
  connectionKey: (value): value is string => isString(value) && !!value,
  targetDir: isString,
  seriesName: isString,
  libraryId: optional(isNumber),
  sourceSeriesIds: arrayOf(isPositiveId),
  targetSeriesId: optional(isPositiveId),
  completedTargetSeriesId: optional(isPositiveId),
  coverCheckedSeriesId: optional(isPositiveId),
  // Any safe integer: zero when Kavita had no series yet.
  seriesIdCeiling: optional((value): value is number =>
    Number.isSafeInteger(value)
  ),
  rootJobId: optional(isPositiveId),
  sourceAliases: optional(recordOf(isStringArray)),
  moves: optional(
    arrayOf(
      objectOf({
        source: isString,
        destination: isString,
        sha256: isSha256,
        status: literal("pending", "published"),
      })
    )
  ),
  inheritedFields: protectedFields,
  policies: arrayOf(
    objectOf({
      seriesId: isPositiveId,
      revision: isNonNegativeInteger,
      lockedFields: protectedFields,
    })
  ),
  identities: arrayOf(
    objectOf({
      seriesId: isPositiveId,
      libraryId: isPositiveId,
      folderPath: optional(isString),
    })
  ),
  archives: arrayOf(
    objectOf({ path: isString, seriesId: optional(isPositiveId) })
  ),
});

/** Hydrate merge-owned execution state from `jobs.state_json` (client payloads can never forge mergeProtection). */
export function hydrateMergeState(
  persistedState: Record<string, unknown>,
  rawPayload: Record<string, unknown>
): JobStateHydration {
  const combined = { ...rawPayload, ...persistedState };
  const state: Partial<JobExecutionState> = {};
  if (isRecord(combined.mergeDownloadIds)) {
    state.mergeDownloadIds = Object.fromEntries(
      Object.entries(combined.mergeDownloadIds).filter(
        (entry): entry is [string, number] => isPositiveId(entry[1])
      )
    );
  }
  if (isStringRecord(combined.chapters)) state.chapters = combined.chapters;
  if (isStringArray(combined.sourceFiles))
    state.sourceFiles = combined.sourceFiles;
  let validationError: string | undefined;
  // Only the server state column can authorize retained Protected Merge evidence.
  if (persistedState.mergeProtection !== undefined) {
    const protection = persistedState.mergeProtection;
    if (!isMergeProtectionState(protection)) {
      validationError = "Invalid retained merge protection evidence";
    } else {
      state.mergeProtection = protection;
    }
  }
  return { state, validationError };
}

export function initialMergeState(
  payload: JobPayload
): Record<string, unknown> {
  return {
    mergeDownloadIds: payload.mergeDownloadIds,
    sourceFiles: payload.mergeDownloadIds ? payload.sourceFiles : undefined,
    chapters: payload.mergeDownloadIds ? payload.chapters : undefined,
  };
}

export function stateForMergeRetry(failedJob: Job): Record<string, unknown> {
  return {
    mergeProtection: failedJob.payload.mergeProtection,
    sourceFiles: failedJob.payload.sourceFiles,
    chapters: failedJob.payload.chapters,
    mergeDownloadIds: failedJob.payload.mergeDownloadIds,
  };
}

type MovedPaths = ReadonlyMap<string, string>;

/** Where each published move of a merge put its archive. */
export const publishedMoves = (state: MergeProtectionState): MovedPaths =>
  new Map(
    (state.moves ?? [])
      .filter((move) => move.status === "published")
      .map((move) => [move.source, move.destination])
  );

/** The merge's file list and chapter numbers, with moved archives at their new path. */
export function relocate(
  moved: MovedPaths,
  { sourceFiles, chapters }: Pick<JobPayload, "sourceFiles" | "chapters">
): Pick<JobPayload, "sourceFiles" | "chapters"> {
  const at = (file: string) => moved.get(file) ?? file;
  return {
    sourceFiles: sourceFiles?.map(at),
    chapters:
      chapters &&
      Object.fromEntries(
        Object.entries(chapters).map(([file, number]) => [at(file), number])
      ),
  };
}

export const relocateArchives = (
  moved: MovedPaths,
  archives: MergeProtectionState["archives"]
): MergeProtectionState["archives"] =>
  archives.map((archive) => ({
    ...archive,
    path: moved.get(archive.path) ?? archive.path,
  }));

/** Preserve independent checkpoints and complete every Retry Family sibling atomically. */
export function persistMergeState(
  jobId: number,
  update: MergeStateUpdate
): void {
  const db = getDb();
  const row = db
    .select({ type: schema.jobs.type, stateJson: schema.jobs.stateJson })
    .from(schema.jobs)
    .where(eq(schema.jobs.id, jobId))
    .get();
  if (!row || row.type !== "merge-series") return;
  db.transaction(() => {
    db.update(schema.jobs)
      .set({
        stateJson: JSON.stringify({
          ...readStateObject(row.stateJson),
          ...update,
        }),
      })
      .where(eq(schema.jobs.id, jobId))
      .run();
    const protection = update.mergeProtection;
    if (!protection?.completedTargetSeriesId || !protection.rootJobId) return;
    const moved = publishedMoves(protection);
    const siblings = db
      .select({
        id: schema.jobs.id,
        type: schema.jobs.type,
        payloadJson: schema.jobs.payloadJson,
        stateJson: schema.jobs.stateJson,
      })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.type, "merge-series"),
          sql`json_valid(${schema.jobs.stateJson}) AND json_extract(${schema.jobs.stateJson}, '$.mergeProtection.rootJobId') = ${protection.rootJobId}`
        )
      )
      .all();
    for (const sibling of siblings) {
      if (sibling.id === jobId) continue;
      const saved = readStateObject(sibling.stateJson);
      const decoded = readJobPayload(
        sibling.type,
        sibling.payloadJson,
        sibling.stateJson,
        hydrateMergeState
      ).payload;
      const previous = decoded.mergeProtection;
      if (
        !previous ||
        previous.rootJobId !== protection.rootJobId ||
        previous.connectionKey !== protection.connectionKey
      )
        continue;
      const mergeProtection: MergeProtectionState = {
        ...previous,
        targetSeriesId: protection.targetSeriesId,
        completedTargetSeriesId: protection.completedTargetSeriesId,
        coverCheckedSeriesId:
          protection.coverCheckedSeriesId ?? previous.coverCheckedSeriesId,
        policies: protection.policies,
        inheritedFields: protection.inheritedFields,
        identities: protection.identities,
        moves: protection.moves,
        archives: relocateArchives(moved, previous.archives),
      };
      db.update(schema.jobs)
        .set({
          stateJson: JSON.stringify({
            ...saved,
            ...relocate(moved, decoded),
            mergeProtection,
          }),
        })
        .where(eq(schema.jobs.id, sibling.id))
        .run();
    }
  });
}

type IncompleteMergeRow = ReturnType<typeof scanIncompleteMergeRows>[number];

/**
 * Protected Merge rows: created, removed, or their type, status, command or
 * retained state written. Progress writes to a running merge are frequent and
 * change neither, so they do not count.
 */
const MERGE_STATE = "module:merge_state";
trackTopic(
  MERGE_STATE,
  (["INSERT", "UPDATE", "DELETE"] as const).map((event) => ({
    table: "jobs",
    event,
    ...(event === "UPDATE"
      ? { columns: ["type", "status", "payload_json", "state_json"] }
      : {}),
    when:
      event === "INSERT"
        ? "NEW.type = 'merge-series'"
        : event === "DELETE"
          ? "OLD.type = 'merge-series'"
          : "OLD.type = 'merge-series' OR NEW.type = 'merge-series'",
  }))
);

/**
 * Incomplete merge rows per connection, as of a `MERGE_STATE` revision. Every
 * write a merge row's decoded state depends on bumps the revision, so a
 * cached list is never stale.
 */
const incompleteRowsCache = new Map<
  string,
  { revision: number; rows: readonly IncompleteMergeRow[] }
>();

/** Unfinished merge rows of a connection; scans `jobs` only after a merge row was written. */
export function queryIncompleteMergeRows(
  connectionKey: string
): IncompleteMergeRow[] {
  const revision = topicRevision(MERGE_STATE);
  const cached = incompleteRowsCache.get(connectionKey);
  if (cached?.revision === revision) return [...cached.rows];
  const rows = scanIncompleteMergeRows(connectionKey);
  incompleteRowsCache.set(connectionKey, { revision, rows });
  return [...rows];
}

function scanIncompleteMergeRows(connectionKey: string) {
  const stateColumn = schema.jobs.stateJson;
  const retained = (field: string) =>
    sql`(case when json_valid(${stateColumn}) then json_extract(${stateColumn}, ${`$.mergeProtection.${field}`}) end)`;
  return getDb()
    .select({
      id: schema.jobs.id,
      type: schema.jobs.type,
      status: schema.jobs.status,
      payloadJson: schema.jobs.payloadJson,
      stateJson: schema.jobs.stateJson,
    })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.type, "merge-series"),
        sql`${retained("connectionKey")} = ${connectionKey}`,
        sql`not (${schema.jobs.status} = 'completed' and ${retained("completedTargetSeriesId")} is not null)`
      )
    )
    .all();
}
