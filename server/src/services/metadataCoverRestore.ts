import { and, eq } from "drizzle-orm";
import { retainedCoverCache } from "./retainedCoverCache.js";
import { mapLimit } from "../lib/http.js";
import { getDb, schema } from "../db/index.js";
import type { KavitaClient } from "../kavita/client.js";
import type { MetadataSnapshot } from "../contracts/metadataHistory.js";
import type {
  CoverTarget,
  CoverRestoreSelection,
  CoverRestorePreview,
  RecordedCover,
  CoverNativeLockChoice,
} from "../contracts/metadataCovers.js";
import {
  coverHistory,
  hasRetainedCoverAsset,
  type CoverCheckpointRow,
} from "./metadataCovers.js";
import {
  observeCover,
  retainCoverObservation,
  sameCoverObservation,
  coverTargetKey,
  hasCoverAssetMetadata,
  loadCoverAsset,
  type CoverObservation,
  type CoverEvidence,
} from "./coverObservations.js";
import { getKavitaConnection } from "./settings.js";
import { kavitaConnectionKey } from "./kavitaState.js";

export interface ApprovedCoverRestore {
  target: CoverTarget;
  name: string;
  sourceOperationId: string;
  sourceAssetId: string;
  requestedLock: boolean;
  nativeLock: CoverNativeLockChoice;
  expected: Omit<CoverObservation, "data">;
}
export interface PreparedCoverRestores {
  approved: ApprovedCoverRestore[];
  previews: CoverRestorePreview[];
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const positiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const assetHash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const nullableText = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

function isEvidence(value: unknown): value is CoverEvidence {
  if (
    !object(value) ||
    !positiveId(value.seriesId) ||
    !positiveId(value.libraryId) ||
    !nullableText(value.token) ||
    (value.folderPath !== undefined && !nullableText(value.folderPath)) ||
    (value.installationId !== undefined &&
      typeof value.installationId !== "string")
  )
    return false;
  const volume = value.volume;
  return (
    volume === undefined ||
    (object(volume) &&
      positiveId(volume.id) &&
      positiveId(volume.seriesId) &&
      typeof volume.createdUtc === "string" &&
      Number.isFinite(Date.parse(volume.createdUtc)) &&
      assetHash(volume.membership))
  );
}
function isApproved(value: unknown): value is ApprovedCoverRestore {
  if (
    !object(value) ||
    !object(value.target) ||
    !["series", "volume"].includes(String(value.target.kind)) ||
    (value.target.kind === "volume"
      ? !positiveId(value.target.volumeId)
      : value.target.volumeId !== undefined) ||
    typeof value.name !== "string" ||
    typeof value.sourceOperationId !== "string" ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(value.sourceOperationId) ||
    !assetHash(value.sourceAssetId) ||
    typeof value.requestedLock !== "boolean" ||
    !["preserve", "saved", "locked", "unlocked"].includes(
      String(value.nativeLock)
    )
  )
    return false;
  const expected = value.expected;
  if (
    !object(expected) ||
    !["captured", "absent"].includes(String(expected.state)) ||
    (expected.assetId !== null && !assetHash(expected.assetId)) ||
    !nullableText(expected.mediaType) ||
    !(expected.locked === null || typeof expected.locked === "boolean") ||
    !nullableText(expected.nativeLockReason) ||
    typeof expected.name !== "string" ||
    !isEvidence(expected.evidence)
  )
    return false;
  return value.target.kind === "series"
    ? expected.evidence.volume === undefined
    : expected.evidence.volume?.id === value.target.volumeId;
}
export function parseApprovedCoverRestores(
  json: string
): ApprovedCoverRestore[] {
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value) || value.length > 2000 || !value.every(isApproved))
    throw new Error("Approved cover restore evidence is malformed");
  return value;
}

/** The cover a selection names; a volume selection always carries its id once parsed. */
function selectedTarget(selection: CoverRestoreSelection): CoverTarget {
  if (selection.kind === "series") return { kind: "series" };
  if (selection.volumeId === undefined)
    throw new Error("A volume cover selection has no volume id");
  return { kind: "volume", volumeId: selection.volumeId };
}

function historicalIdentityMatches(
  row: CoverCheckpointRow,
  target: CoverTarget,
  side: "before" | "after",
  selected: MetadataSnapshot,
  current: CoverObservation
): boolean {
  if (
    selected.series.id !== current.evidence.seriesId ||
    selected.series.libraryId !== current.evidence.libraryId ||
    (Object.hasOwn(selected.series, "folderPath") &&
      selected.series.folderPath !== current.evidence.folderPath)
  )
    return false;
  const json =
    side === "before" ? row.beforeEvidenceJson : row.afterEvidenceJson;
  const evidence: unknown = json ? JSON.parse(json) : null;
  if (
    object(evidence) &&
    typeof evidence.installationId === "string" &&
    evidence.installationId !== current.evidence.installationId
  )
    return false;
  if (target.kind === "series") return true;
  if (!object(evidence) || !object(evidence.volume) || !current.evidence.volume)
    return false;
  // Creation identity survives ordinary chapter additions/renumbering but detects reused numeric IDs.
  return (
    evidence.volume.id === target.volumeId &&
    evidence.volume.seriesId === selected.series.id &&
    evidence.volume.createdUtc === current.evidence.volume.createdUtc
  );
}
function publicObservation(value: CoverObservation): RecordedCover {
  return {
    state: value.state,
    assetId: value.assetId,
    mediaType: value.mediaType,
    byteSize: value.data?.length ?? null,
    nativeLocked: value.locked,
    nativeLockReason: value.nativeLockReason,
    reason: null,
  };
}

export async function prepareCoverRestores(
  client: KavitaClient,
  current: MetadataSnapshot,
  selected: MetadataSnapshot,
  operationId: string,
  side: "before" | "after",
  selections: CoverRestoreSelection[],
  lockedFields: readonly string[],
  /** Read-only Task previews do not retain images or authorize writes. */
  pinnedAssets: Set<string> | null
): Promise<PreparedCoverRestores> {
  const result: PreparedCoverRestores = { approved: [], previews: [] };
  if (!selections.length) return result;
  const db = getDb();
  const key = kavitaConnectionKey(getKavitaConnection().baseUrl),
    history = coverHistory(operationId);
  const seriesRow = selections.some((s) => s.kind !== "volume")
    ? db
        .select()
        .from(schema.metadataSeriesCovers)
        .where(eq(schema.metadataSeriesCovers.operationId, operationId))
        .get()
    : undefined;
  const volumeRowsById = new Map(
    selections.some((s) => s.kind === "volume")
      ? db
          .select()
          .from(schema.metadataVolumeCovers)
          .where(eq(schema.metadataVolumeCovers.operationId, operationId))
          .all()
          .map((row) => [row.volumeId, row] as const)
      : []
  );
  const volumeHistory = new Map(
    history?.volumes.map((item) => [item.volumeId, item])
  );
  const approvals = await mapLimit(
    selections,
    4,
    async (selection, index): Promise<ApprovedCoverRestore | undefined> => {
      const target = selectedTarget(selection);
      const checkpoint =
        target.kind === "series"
          ? history?.series
          : volumeHistory.get(target.volumeId);
      const row =
        target.kind === "series"
          ? seriesRow
          : volumeRowsById.get(target.volumeId);
      const nativeLock = selection.nativeLock ?? "preserve";
      const restoreTo: RecordedCover = checkpoint
        ? checkpoint[side]
        : {
            state: "unavailable",
            assetId: null,
            mediaType: null,
            byteSize: null,
            nativeLocked: null,
            reason: "No retained image exists for this target",
          };
      const preview: CoverRestorePreview = {
        target,
        name:
          checkpoint?.name ??
          (target.kind === "series"
            ? "Series cover"
            : `Volume #${target.volumeId}`),
        current: {
          state: "unavailable",
          assetId: null,
          mediaType: null,
          byteSize: null,
          nativeLocked: null,
          reason: "Current cover has not been inspected",
        },
        restoreTo,
        available: false,
        reason: null,
        nativeLock,
        requestedLock: null,
        nativeLockReadbackAvailable: false,
        laterEdit: false,
      };
      result.previews[index] = preview;
      try {
        if (!row || !checkpoint)
          throw new Error("This cover snapshot is unavailable");
        const unavailable = !checkpoint.restoreAvailability[side].available
          ? (checkpoint.restoreAvailability[side].reason ??
            "This cover snapshot is unavailable")
          : !restoreTo.assetId ||
              !hasRetainedCoverAsset(
                current.series.id,
                operationId,
                restoreTo.assetId
              )
            ? "The retained source image failed authorization or integrity checks"
            : null;
        // An undo still needs the post-write fingerprint when the original
        // image was absent or has expired. Never pin these read-only checks.
        const hasAfter =
          row.afterState === "absent" ||
          (row.afterState === "captured" && !!row.afterAssetId);
        if (unavailable && (pinnedAssets || !hasAfter))
          throw new Error(unavailable);
        if (!pinnedAssets && hasAfter) preview.laterEdit = true;
        const observed = await observeCover(
          client,
          current.series.id,
          target,
          current,
          key
        );
        preview.current = publicObservation(observed);
        preview.nativeLockReadbackAvailable = observed.locked !== null;
        preview.laterEdit =
          (hasAfter &&
            (row.afterState !== observed.state ||
              row.afterAssetId !== observed.assetId ||
              !historicalIdentityMatches(
                row,
                target,
                "after",
                selected,
                observed
              ))) ||
          (row.afterLocked !== null &&
            observed.locked !== null &&
            row.afterLocked !== observed.locked);
        if (unavailable || !restoreTo.assetId)
          throw new Error(unavailable ?? "No retained image");
        if (pinnedAssets) {
          retainCoverObservation(observed);
          if (observed.assetId) pinnedAssets.add(observed.assetId);
        }
        if (!historicalIdentityMatches(row, target, side, selected, observed))
          throw new Error(
            "Historical cover belongs to a changed series, installation or volume identity"
          );
        if (lockedFields.includes("cover"))
          throw new Error(
            "Cover is protected from H-Tosho sync; unlock it and refresh the preview"
          );
        const requestedLock =
          nativeLock === "locked"
            ? true
            : nativeLock === "unlocked"
              ? false
              : nativeLock === "saved"
                ? restoreTo.nativeLocked
                : observed.locked;
        if (requestedLock === null)
          throw new Error(
            nativeLock === "saved"
              ? "The saved native lock was not captured; choose Locked or Unlocked explicitly"
              : "Kavita does not expose the current volume lock; choose Locked or Unlocked explicitly, then refresh"
          );
        preview.requestedLock = requestedLock;
        preview.available = true;
        const { data: _data, ...expected } = observed;
        return {
          target,
          name: preview.name,
          sourceOperationId: operationId,
          sourceAssetId: restoreTo.assetId,
          requestedLock,
          nativeLock,
          expected,
        };
      } catch (error) {
        preview.reason =
          error instanceof Error
            ? error.message
            : "Cover restoration is unavailable";
        return undefined;
      }
    }
  );
  result.approved = approvals.filter((cover) => cover !== undefined);
  return result;
}

export async function recheckCoverRestores(
  client: KavitaClient,
  current: MetadataSnapshot,
  covers: ApprovedCoverRestore[],
  sourceOperationId: string
): Promise<Map<string, CoverObservation>> {
  const key = kavitaConnectionKey(getKavitaConnection().baseUrl);
  const observedByKey = new Map<string, CoverObservation>();
  await mapLimit(covers, 4, async (cover) => {
    if (
      cover.sourceOperationId !== sourceOperationId ||
      cover.expected.evidence.seriesId !== current.series.id ||
      !hasRetainedCoverAsset(
        current.series.id,
        sourceOperationId,
        cover.sourceAssetId
      )
    )
      throw new Error(
        "Approved cover source no longer belongs to this operation"
      );
    const observed = await observeCover(
      client,
      current.series.id,
      cover.target,
      current,
      key
    );
    if (!sameCoverObservation(cover.expected, observed))
      throw new Error(
        `${cover.name}: current image, native lock or indexed identity changed after preview; review required`
      );
    observedByKey.set(coverTargetKey(cover.target), observed);
  });
  return observedByKey;
}

const previewAssets = retainedCoverCache<{
  expiresAt: number;
  assetIds: Set<string>;
}>(
  "module:retained_preview_covers",
  ["metadata_restore_previews", "metadata_restore_plans"],
  64,
  { fresh: (value) => value.expiresAt > Date.now() }
);

function authorizeRetainedPreviewCoverAsset(
  seriesId: number,
  previewId: string,
  assetId: string
): boolean {
  if (
    !positiveId(seriesId) ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(previewId) ||
    !assetHash(assetId)
  )
    return false;
  const db = getDb(),
    key = kavitaConnectionKey(getKavitaConnection().baseUrl);
  const authorization = previewAssets(
    JSON.stringify([key, seriesId, previewId]),
    () => {
      const previews = schema.metadataRestorePreviews;
      const preview = db
        .select({
          expiresAt: previews.expiresAt,
          previewJson: previews.previewJson,
        })
        .from(previews)
        .where(
          and(
            eq(previews.id, previewId),
            eq(previews.seriesId, seriesId),
            eq(previews.connectionKey, key)
          )
        )
        .get();
      const expiresAt = preview ? Date.parse(preview.expiresAt) : 0;
      const assetIds = new Set<string>();
      if (preview && expiresAt > Date.now()) {
        try {
          const value: unknown = JSON.parse(preview.previewJson);
          if (!object(value) || !Array.isArray(value.covers)) return null;
          for (const cover of value.covers)
            if (
              object(cover) &&
              object(cover.current) &&
              assetHash(cover.current.assetId)
            )
              assetIds.add(cover.current.assetId);
          return { expiresAt, assetIds };
        } catch {
          return null;
        }
      }
      const plans = schema.metadataRestorePlans;
      const plan = db
        .select({ coversJson: plans.coversJson })
        .from(plans)
        .where(
          and(
            eq(plans.previewId, previewId),
            eq(plans.seriesId, seriesId),
            eq(plans.connectionKey, key)
          )
        )
        .get();
      if (!plan) return null;
      try {
        for (const cover of parseApprovedCoverRestores(plan.coversJson))
          if (cover.expected.assetId) assetIds.add(cover.expected.assetId);
        return { expiresAt: Infinity, assetIds };
      } catch {
        return null;
      }
    }
  );
  return authorization?.assetIds.has(assetId) ?? false;
}

/** Light authorization + existence check without loading or hashing the SQLite BLOB. */
export function hasRetainedPreviewCoverAsset(
  seriesId: number,
  previewId: string,
  assetId: string
): boolean {
  return (
    authorizeRetainedPreviewCoverAsset(seriesId, previewId, assetId) &&
    hasCoverAssetMetadata(assetId)
  );
}

/** Current preview images are authorized by their retained preview or durable approved plan. */
export function retainedPreviewCoverAsset(
  seriesId: number,
  previewId: string,
  assetId: string
): { data: Buffer; mediaType: string } | null {
  if (!authorizeRetainedPreviewCoverAsset(seriesId, previewId, assetId))
    return null;
  return loadCoverAsset(assetId);
}
