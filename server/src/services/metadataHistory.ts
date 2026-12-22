import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { and, desc, eq, lt } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import type { KavitaClient } from "../kavita/client.js";
import type {
  KavitaSeriesDto,
  KavitaSeriesMetadataDto,
} from "../kavita/types.js";
import { captureArchiveSnapshot, type ArchiveSnapshot } from "../lib/cbz.js";
import { parseComicInfo } from "../downloader/comicinfo.js";
import { archiveMutations, archiveResourceAsync } from "../lib/mutations.js";
import { mapLimit } from "../lib/http.js";
import {
  EXCLUDABLE_FIELDS,
  isSameLink,
  splitWebLinks,
  type SyncField,
} from "../contracts/metadata.js";
import {
  parseFieldList,
  parseMetadataSnapshot,
  type MetadataSnapshot,
  type MetadataHistoryEntry,
  type MetadataHistoryDetail,
  type ArchiveHistory,
} from "../contracts/metadataHistory.js";
import {
  hasFields,
  isStringArray,
  parseJson,
  readField,
} from "../contracts/guards.js";
import {
  RESTORABLE_METADATA_FIELDS,
  getMetadataRestoreFieldAvailability,
  changedMetadataFields,
} from "../contracts/metadataRestore.js";
import { matchSnapshot } from "./matchRecords.js";
import { getKavitaConnection } from "./settings.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import { getFieldPolicy } from "./fieldPolicies.js";
import type { CoverObservationClient } from "./coverObservations.js";
import {
  coverJournal,
  coverHistoryBatch,
  interruptCoverHistory,
} from "./metadataCovers.js";
import type { CoverHistory, CoverTarget } from "../contracts/metadataCovers.js";

const connection = () => kavitaConnectionKey(getKavitaConnection().baseUrl);
export function describeMetadataPatch(
  payload: object
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(EXCLUDABLE_FIELDS)
      .filter(([, key]) => Object.hasOwn(payload, key))
      .map(([field, key]) => [field, readField(payload, key)])
  );
}
const keys: Record<string, [string, string?]> = {
  title: ["name", "nameLocked"],
  summary: ["summary", "summaryLocked"],
  genres: ["genres", "genresLocked"],
  tags: ["tags", "tagsLocked"],
  sortName: ["sortName", "sortNameLocked"],
  localizedName: ["localizedName", "localizedNameLocked"],
  writers: ["writers", "writerLocked"],
  artists: ["pencillers", "pencillerLocked"],
  releaseDate: ["releaseYear", "releaseYearLocked"],
  language: ["language", "languageLocked"],
  status: ["publicationStatus", "publicationStatusLocked"],
  url: ["webLinks"],
};
export type MetadataSnapshotClient = Pick<
  KavitaClient,
  "getSeriesDto" | "getSeriesMetadata"
>;
/** Snapshot reads plus the cover reads the operation's cover journal may make. */
export type MetadataHistoryClient = MetadataSnapshotClient &
  CoverObservationClient;

export async function captureMetadataSnapshotWithRaw(
  client: MetadataSnapshotClient,
  seriesId: number,
  verifyMetadataIdentity = false
): Promise<{
  snapshot: MetadataSnapshot;
  series: KavitaSeriesDto;
  metadata: KavitaSeriesMetadataDto;
}> {
  const [series, metadata] = await Promise.all([
    client.getSeriesDto(seriesId),
    client.getSeriesMetadata(seriesId),
  ]);
  if (series.id !== seriesId || !Number.isSafeInteger(series.libraryId))
    throw new Error("History target identity could not be verified");
  if (verifyMetadataIdentity && metadata.seriesId !== seriesId)
    throw new Error("Metadata target identity could not be verified");
  const fields: MetadataSnapshot["fields"] = {};
  for (const [field, [key, lock]] of Object.entries(keys)) {
    const source: object = ["title", "sortName", "localizedName"].includes(
      field
    )
      ? series
      : metadata;
    const nativeLocked = lock ? readField(source, lock) : undefined;
    fields[field] = {
      present: Object.hasOwn(source, key),
      ...(Object.hasOwn(source, key) ? { value: readField(source, key) } : {}),
      ...(typeof nativeLocked === "boolean" ? { nativeLocked } : {}),
    };
  }
  return {
    snapshot: {
      titleContext: {
        sortName: series.sortName,
        sortNameLocked: series.sortNameLocked,
        localizedName: series.localizedName,
        localizedNameLocked: series.localizedNameLocked,
        coverFingerprint:
          series.coverImage === undefined
            ? undefined
            : createHash("sha256")
                .update(JSON.stringify(series.coverImage))
                .digest("hex"),
        coverImageLocked: series.coverImageLocked,
      },
      series: {
        id: series.id,
        libraryId: series.libraryId,
        name: series.name ?? null,
        ...(Object.hasOwn(series, "folderPath")
          ? { folderPath: series.folderPath }
          : {}),
      },
      fields,
    },
    series,
    metadata,
  };
}
/**
 * The live Kavita series and metadata an operation's history starts from,
 * read once and reused by the operation itself instead of fetched again.
 */
export interface MetadataHistoryBefore {
  connectionKey: string;
  snapshot: MetadataSnapshot;
  series: KavitaSeriesDto;
  metadata: KavitaSeriesMetadataDto;
}
export async function captureMetadataHistoryBefore(
  client: MetadataSnapshotClient,
  seriesId: number
): Promise<MetadataHistoryBefore> {
  const connectionKey = connection();
  const captured = await captureMetadataSnapshotWithRaw(client, seriesId);
  if (connection() !== connectionKey)
    throw new Error("Kavita connection changed before history capture");
  return { connectionKey, ...captured };
}
export async function captureMetadataSnapshot(
  client: MetadataSnapshotClient,
  seriesId: number,
  verifyMetadataIdentity = false
): Promise<MetadataSnapshot> {
  return (
    await captureMetadataSnapshotWithRaw(
      client,
      seriesId,
      verifyMetadataIdentity
    )
  ).snapshot;
}
const MAX_ARCHIVE_SNAPSHOTS = 2000;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_CONCURRENCY = 4;

/** Snapshot one archive under its mutation lock, resolving its identity without blocking. */
async function snapshotArchive(target: string): Promise<ArchiveSnapshot> {
  return archiveMutations.run([await archiveResourceAsync(target)], () =>
    captureArchiveSnapshot(target)
  );
}
export interface MetadataJournal {
  operationId: string;
  beforeMetadata?: KavitaSeriesMetadataDto;
  captureArchives: (files: string[]) => Promise<void>;
  skipFieldVerification: (field: SyncField) => void;
  /**
   * `series`: the series DTO the operation has just read under its lock
   * (normally the history's before read), so a first capture reuses it.
   */
  captureSeriesCover: (series?: KavitaSeriesDto) => Promise<void>;
  captureVolumeCover: (volumeId: number) => Promise<void>;
  beginCoverWrite: (
    target: CoverTarget,
    lock: boolean,
    assetId?: string
  ) => void;
  acknowledgeCoverWrite: (target: CoverTarget) => void;
  /** Name the operation's kind once it is known, e.g. which path a repair took. */
  setOrigin: (origin: string) => void;
}

const asText = (item: unknown) =>
  item === null || item === undefined
    ? ""
    : typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean"
      ? String(item)
      : (JSON.stringify(item) ?? "");

function comparable(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return (value as unknown[])
    .map((item): unknown => {
      if (typeof item === "object" && item !== null)
        return readField(item, "name") ?? readField(item, "title");
      return item;
    })
    .map((item) =>
      typeof item === "string" ? item.trim().toLowerCase() : item
    )
    .toSorted((a, b) => {
      const sa = asText(a);
      const sb = asText(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
}

function unverifiedFields(
  after: MetadataSnapshot,
  desired: Record<string, unknown>
): string[] {
  return Object.entries(desired)
    .filter(([field, expected]) => {
      const cell = after.fields[field];
      if (!cell) return false; // Archive changes are shown separately from Kavita field expectations.
      if (!cell.present) return true;
      const actual = comparable(cell.value),
        requested = comparable(expected);
      // Provider tag writes deliberately preserve tags already in Kavita.
      if (field === "tags" && Array.isArray(actual) && Array.isArray(requested))
        return requested.some((tag) => !actual.includes(tag));
      // So does the match's own link, which joins the links already there.
      if (field === "url" && typeof actual === "string" && expected) {
        const links = splitWebLinks(actual);
        return splitWebLinks(asText(expected)).some(
          (link) => !links.some((other) => isSameLink(other, link))
        );
      }
      return JSON.stringify(actual) !== JSON.stringify(requested);
    })
    .map(([field]) => field);
}

/**
 * Thrown by an operation that stopped before changing anything. Its history
 * entry is removed instead of being recorded as a partial change.
 */
export class UnchangedOperationError extends Error {
  override name = "UnchangedOperationError";
}

function discardOperation(id: string): void {
  const db = getDb();
  db.transaction(() => {
    db.delete(schema.metadataOperationSteps)
      .where(eq(schema.metadataOperationSteps.operationId, id))
      .run();
    db.delete(schema.metadataSeriesCovers)
      .where(eq(schema.metadataSeriesCovers.operationId, id))
      .run();
    db.delete(schema.metadataVolumeCovers)
      .where(eq(schema.metadataVolumeCovers.operationId, id))
      .run();
    db.delete(schema.metadataOperations)
      .where(eq(schema.metadataOperations.id, id))
      .run();
  });
}

/** The caller owns the series mutation boundary. Journal preparation fails closed. */
export async function withMetadataHistory<T>(
  client: MetadataHistoryClient,
  seriesId: number,
  origin: string,
  desired: Record<string, unknown>,
  operation: (journal: MetadataJournal) => Promise<T>,
  jobId?: number,
  /** The series as the caller already captured it for this operation. */
  captured?: MetadataHistoryBefore
): Promise<T> {
  const reused =
    captured?.snapshot.series.id === seriesId ? captured : undefined;
  // A fresh capture checks the connection itself; a reused one may predate a change.
  if (reused && connection() !== reused.connectionKey)
    throw new Error("Kavita connection changed before history capture");
  const {
    connectionKey: key,
    snapshot: before,
    metadata: beforeMetadata,
  } = reused ?? (await captureMetadataHistoryBefore(client, seriesId));
  const matching =
    jobId && (origin === "provider-apply" || origin === "automatic-sync");
  if (matching) {
    const { installId } = getKavitaConnection();
    if (installId) before.installationId = installId;
  }
  const id = randomUUID(),
    db = getDb();
  db.insert(schema.metadataOperations)
    .values({
      id,
      connectionKey: key,
      seriesId,
      jobId,
      origin,
      fieldsJson: JSON.stringify(Object.keys(desired)),
      desiredJson: JSON.stringify(desired),
      policyRevision: getFieldPolicy(seriesId).revision,
      beforeJson: JSON.stringify(before),
      matchBeforeJson: matching ? matchSnapshot(key, seriesId) : null,
      createdAt: new Date().toISOString(),
    })
    .run();
  const files = new Set<string>();
  const covers = coverJournal(client, id, seriesId, before, key);
  const expected = { ...desired };
  let capturedBytes = 0;
  // Only this journal edits its operation's fieldsJson, so once 'cover' is recorded it stays recorded.
  let coverFieldRecorded = false;
  const recordCoverField = () => {
    if (coverFieldRecorded) return;
    const row = db
      .select({ fieldsJson: schema.metadataOperations.fieldsJson })
      .from(schema.metadataOperations)
      .where(eq(schema.metadataOperations.id, id))
      .get();
    if (!row) throw new Error(`Metadata operation ${id} is missing`);
    const fields = parseFieldList(row.fieldsJson);
    if (!fields.includes("cover"))
      db.update(schema.metadataOperations)
        .set({ fieldsJson: JSON.stringify([...fields, "cover"]) })
        .where(eq(schema.metadataOperations.id, id))
        .run();
    coverFieldRecorded = true;
  };
  const journal: MetadataJournal = {
    operationId: id,
    beforeMetadata,
    captureSeriesCover: async (series) => {
      recordCoverField();
      await covers.capture({ kind: "series" }, { series });
    },
    captureVolumeCover: async (volumeId) => {
      recordCoverField();
      await covers.capture({ kind: "volume", volumeId });
    },
    beginCoverWrite: (target, lock, assetId) =>
      covers.beginWrite(target, lock, assetId),
    acknowledgeCoverWrite: (target) => covers.acknowledge(target),
    setOrigin: (value) => {
      db.update(schema.metadataOperations)
        .set({ origin: value })
        .where(eq(schema.metadataOperations.id, id))
        .run();
    },
    skipFieldVerification: (field) => {
      delete expected[field];
    },
    captureArchives: async (targets) => {
      // Only record this batch when every before snapshot is ready.
      const pending = [
        ...new Set(targets.map((file) => path.resolve(file))),
      ].filter((target) => !files.has(target));
      if (pending.length === 0) return;
      if (files.size + pending.length > MAX_ARCHIVE_SNAPSHOTS)
        throw new Error("Too many archive snapshots in one operation");
      let bytes = capturedBytes;
      const values = await mapLimit(
        pending,
        SNAPSHOT_CONCURRENCY,
        async (target) => {
          const value = await snapshotArchive(target);
          bytes += Buffer.byteLength(value.xml ?? "", "utf8");
          if (bytes > MAX_SNAPSHOT_BYTES)
            throw new Error(
              "ComicInfo history snapshot exceeds 16 MiB; no further archive changes were started"
            );
          return value;
        }
      );
      const snapshots = new Map<string, ArchiveSnapshot>(
        pending.map((target, index) => [target, values[index]])
      );
      db.transaction(() => {
        for (const [target, value] of snapshots)
          db.insert(schema.metadataOperationSteps)
            .values({
              operationId: id,
              target,
              beforeJson: JSON.stringify(value),
            })
            .run();
      });
      for (const target of snapshots.keys()) files.add(target);
      capturedBytes = bytes;
    },
  };
  let outcome: { failed: false; result: T } | { failed: true; error: unknown };
  try {
    outcome = { failed: false, result: await operation(journal) };
  } catch (error) {
    if (error instanceof UnchangedOperationError) {
      discardOperation(id);
      throw error;
    }
    outcome = { failed: true, error };
  }
  const { failed } = outcome;
  const failure = outcome.failed ? outcome.error : undefined;
  const result = outcome.failed ? undefined : outcome.result;
  const problems: string[] = [];
  // Cover readback and the metadata snapshot are independent reads.
  const [coverResult, after] = await Promise.all([
    covers.finish(),
    captureMetadataSnapshot(client, seriesId).catch(() => null),
  ]);
  problems.push(...coverResult.problems);
  if (!after)
    problems.push("Could not verify current metadata after the operation");
  if (after && after.series.libraryId !== before.series.libraryId)
    problems.push(
      "Series library changed during the operation; review target identity"
    );
  // Read every archive back first, then checkpoint all steps at once.
  const targets = [...files];
  const readbacks = await mapLimit(
    targets,
    SNAPSHOT_CONCURRENCY,
    async (target) => {
      try {
        return await snapshotArchive(target);
      } catch {
        return null;
      }
    }
  );
  let afterBytes = 0;
  const observed = readbacks.map((value) => {
    if (!value) return null;
    afterBytes += Buffer.byteLength(value.xml ?? "", "utf8");
    // Past the history size limit, the remaining archives stay unverified.
    return afterBytes > MAX_SNAPSHOT_BYTES ? null : value;
  });
  db.transaction(() => {
    for (const [index, target] of targets.entries()) {
      const value = observed[index];
      db.update(schema.metadataOperationSteps)
        .set(
          value
            ? { afterJson: JSON.stringify(value), status: "observed" }
            : { status: "unverified" }
        )
        .where(
          and(
            eq(schema.metadataOperationSteps.operationId, id),
            eq(schema.metadataOperationSteps.target, target)
          )
        )
        .run();
    }
  });
  for (const [index, target] of targets.entries())
    if (!observed[index])
      problems.push(
        `Could not capture archive after operation: ${path.basename(target)}`
      );
  const resultErrors = readField(result, "errors");
  const failedSteps = readField(result, "failed");
  const warnings = readField(result, "warnings");
  const resultWarnings = isStringArray(warnings) ? warnings : [];
  if (isStringArray(resultErrors)) problems.push(...resultErrors);
  if (typeof failedSteps === "number" && failedSteps)
    problems.push(`${failedSteps} operation step(s) failed`);
  if (after && (origin === "provider-apply" || origin === "automatic-sync")) {
    const fields = unverifiedFields(after, expected);
    if (fields.length)
      problems.push(
        `Requested values were not confirmed: ${fields.join(", ")}`
      );
  }
  const status = failed
    ? failure instanceof Error && failure.name === "JobCancelled"
      ? "cancelled"
      : "partial"
    : problems.length
      ? "unverified"
      : "completed";
  const changes = changedMetadataFields(before, after);
  if (
    jobId &&
    (origin === "provider-apply" || origin === "automatic-sync") &&
    (changes.length ||
      coverResult.changed ||
      readField(result, "coverUpdated") ||
      readField(result, "volumeCoversUpdated") ||
      readField(result, "titleFilesUpdated") ||
      (!failed && !problems.length))
  ) {
    db.insert(schema.taskMatches)
      .values({
        operationId: id,
        jobId,
        connectionKey: key,
        seriesId,
        name: before.series.name ?? `Series #${seriesId}`,
      })
      .onConflictDoNothing()
      .run();
  }
  db.update(schema.metadataOperations)
    .set({
      afterJson: after ? JSON.stringify(after) : null,
      matchAfterJson: matching ? matchSnapshot(key, seriesId) : null,
      changedFieldsJson: JSON.stringify(changes),
      status,
      message:
        [
          failed
            ? failure instanceof Error
              ? failure.message
              : String(failure)
            : "",
          ...problems,
          ...coverResult.warnings,
          ...resultWarnings,
        ]
          .filter(Boolean)
          .join("; ") || null,
      finishedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(schema.metadataOperations.id, id),
        eq(schema.metadataOperations.status, "running")
      )
    )
    .run();
  if (outcome.failed) throw outcome.error;
  return outcome.result;
}

type Row = Omit<
  typeof schema.metadataOperations.$inferSelect,
  | "matchUndo"
  | "matchBeforeJson"
  | "matchAfterJson"
  | "desiredJson"
  | "connectionKey"
  | "seriesId"
  | "policyRevision"
  | "version"
  | "beforeJson"
  | "afterJson"
>;
function summary(row: Row, cover?: CoverHistory): MetadataHistoryEntry {
  return {
    id: row.id,
    sequence: row.sequence,
    origin: row.origin,
    status: row.status,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
    fields: parseFieldList(row.fieldsJson),
    changedFields: [
      ...parseFieldList(row.changedFieldsJson),
      ...(cover?.series?.changed ||
      cover?.volumes.some((volume) => volume.changed)
        ? ["cover"]
        : []),
    ],
    message: row.message,
    jobId: row.jobId,
    restoredFromOperationId: row.restoredFromOperationId,
  };
}
export function listMetadataHistory(seriesId: number, cursor?: number) {
  const rows = getDb()
    .select({
      id: schema.metadataOperations.id,
      sequence: schema.metadataOperations.sequence,
      origin: schema.metadataOperations.origin,
      status: schema.metadataOperations.status,
      createdAt: schema.metadataOperations.createdAt,
      finishedAt: schema.metadataOperations.finishedAt,
      fieldsJson: schema.metadataOperations.fieldsJson,
      changedFieldsJson: schema.metadataOperations.changedFieldsJson,
      message: schema.metadataOperations.message,
      jobId: schema.metadataOperations.jobId,
      restoredFromOperationId:
        schema.metadataOperations.restoredFromOperationId,
    })
    .from(schema.metadataOperations)
    .where(
      and(
        eq(schema.metadataOperations.connectionKey, connection()),
        eq(schema.metadataOperations.seriesId, seriesId),
        cursor ? lt(schema.metadataOperations.sequence, cursor) : undefined
      )
    )
    .orderBy(desc(schema.metadataOperations.sequence))
    .limit(21)
    .all();
  const page = rows.slice(0, 20);
  const coversByOp = coverHistoryBatch(page);
  const items = page.map((row) => summary(row, coversByOp.get(row.id)));
  return {
    items,
    nextCursor: rows.length > 20 ? (items.at(-1)?.sequence ?? null) : null,
  };
}
export function metadataHistoryDetail(
  seriesId: number,
  id: string
): MetadataHistoryDetail | null {
  const row = getDb()
    .select()
    .from(schema.metadataOperations)
    .where(
      and(
        eq(schema.metadataOperations.connectionKey, connection()),
        eq(schema.metadataOperations.seriesId, seriesId),
        eq(schema.metadataOperations.id, id)
      )
    )
    .get();
  if (!row) return null;
  const before = parseMetadataSnapshot(row.beforeJson);
  const after = row.afterJson ? parseMetadataSnapshot(row.afterJson) : null;
  const policy = getFieldPolicy(seriesId);
  const covers = coverHistoryBatch([row]).get(id);
  const availability = (
    value: MetadataSnapshot | null,
    side: "before" | "after"
  ) =>
    RESTORABLE_METADATA_FIELDS.map((field) => {
      const result = getMetadataRestoreFieldAvailability(
        field,
        value?.fields[field]
      );
      if (
        row.status === "running" ||
        (side === "after" && row.status === "unverified")
      ) {
        return {
          ...result,
          available: false,
          nativeLockAvailable: false,
          reason:
            row.status === "running"
              ? "Source operation is still running"
              : "After snapshot is unverified; per-field verification was not recorded",
        };
      }
      return policy.lockedFields.includes(field)
        ? {
            ...result,
            available: false,
            reason: "Protected by H-Tosho field policy",
            nativeLockAvailable: false,
          }
        : result;
    });
  return {
    ...summary(row, covers),
    before: publicSnapshot(before),
    after: after ? publicSnapshot(after) : null,
    ...(covers ? { covers } : {}),
    archives: getDb()
      .select()
      .from(schema.metadataOperationSteps)
      .where(eq(schema.metadataOperationSteps.operationId, id))
      .all()
      .map(archiveDetail),
    restoreAvailability: {
      before: availability(before, "before"),
      after: availability(after, "after"),
    },
    availability: {
      metadata: row.afterJson ? "captured" : "unverified",
      archives:
        "Captured files only; current identity and fingerprints must pass preview. Moves are not reversible.",
      covers: covers
        ? "Retained series/volume images; API restoration requires current identity/protection checks and explicit conversion review"
        : "No cover mutation was captured; earlier history has no image backup",
      restore:
        "Selected metadata, paired titles, ComicInfo XML and retained covers; preview and approval required",
    },
  };
}

/** Identity paths are private evidence, never historical write authority in API responses. */
function publicSnapshot(value: MetadataSnapshot): MetadataSnapshot {
  const { folderPath: _folderPath, ...series } = value.series;
  return { ...value, series };
}

/** The ComicInfo.xml held by a stored archive snapshot. */
function parseArchiveXml(json: string): { xml: string | null } {
  const value = parseJson(json);
  if (!hasFields(value, { xml: "string | null" }))
    throw new Error("Stored archive snapshot is malformed");
  return { xml: value.xml };
}

function archiveDetail(
  row: typeof schema.metadataOperationSteps.$inferSelect
): ArchiveHistory {
  const before = parseArchiveXml(row.beforeJson);
  const after = row.afterJson ? parseArchiveXml(row.afterJson) : null;
  const beforeFields =
    before.xml === null ? {} : parseComicInfo(before.xml).fields;
  const afterFields =
    after?.xml == null ? {} : parseComicInfo(after.xml).fields;
  const fields = [
    ...new Set([...Object.keys(beforeFields), ...Object.keys(afterFields)]),
  ];
  return {
    id: row.id,
    target: path.basename(row.target),
    status: row.status,
    beforePresent: before.xml !== null,
    afterPresent: after ? after.xml !== null : null,
    changes: fields
      .filter((field) => !after || beforeFields[field] !== afterFields[field])
      .map((field) => ({
        field,
        before: {
          present: Object.hasOwn(beforeFields, field),
          ...(Object.hasOwn(beforeFields, field)
            ? { value: beforeFields[field] }
            : {}),
        },
        ...(after
          ? {
              after: {
                present: Object.hasOwn(afterFields, field),
                ...(Object.hasOwn(afterFields, field)
                  ? { value: afterFields[field] }
                  : {}),
              },
            }
          : {}),
      })),
  };
}
export function interruptMetadataHistory(): void {
  getDb()
    .update(schema.metadataOperations)
    .set({
      status: "interrupted",
      message:
        "Server stopped before verification; inspect current values before retrying",
      finishedAt: new Date().toISOString(),
    })
    .where(eq(schema.metadataOperations.status, "running"))
    .run();
  interruptCoverHistory();
}
