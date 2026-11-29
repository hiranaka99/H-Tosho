import type { RestoreFieldAvailability } from "./metadataRestore.js";
import type { CoverHistory } from "./metadataCovers.js";
import { isRecord, isStringArray, parseJson } from "./guards.js";

export interface RecordedValue {
  present: boolean;
  value?: unknown;
  nativeLocked?: boolean;
}
export interface MetadataSnapshot {
  series: {
    id: number;
    libraryId: number;
    name: string | null;
    folderPath?: string | null;
  };
  installationId?: string;
  /** Current title-write capability evidence; never authority for unrelated historical restoration. */
  titleContext?: {
    sortName?: string | null;
    sortNameLocked?: boolean;
    localizedName?: string | null;
    localizedNameLocked?: boolean;
    coverImageLocked?: boolean;
  };
  fields: Record<string, RecordedValue>;
}
const optional = (value: unknown, check: (item: unknown) => boolean) =>
  value === undefined || check(value);
const nullableText = (value: unknown) =>
  value === null || typeof value === "string";
const isBoolean = (value: unknown) => typeof value === "boolean";

export function isRecordedValue(value: unknown): value is RecordedValue {
  return (
    isRecord(value) &&
    typeof value.present === "boolean" &&
    optional(value.nativeLocked, isBoolean)
  );
}

/** A metadata snapshot as this app records it in history and restore plans. */
export function isMetadataSnapshot(value: unknown): value is MetadataSnapshot {
  if (!isRecord(value) || !isRecord(value.series) || !isRecord(value.fields))
    return false;
  const { series, titleContext } = value;
  return (
    typeof series.id === "number" &&
    typeof series.libraryId === "number" &&
    nullableText(series.name) &&
    optional(series.folderPath, nullableText) &&
    optional(value.installationId, (id) => typeof id === "string") &&
    (titleContext === undefined ||
      (isRecord(titleContext) &&
        optional(titleContext.sortName, nullableText) &&
        optional(titleContext.sortNameLocked, isBoolean) &&
        optional(titleContext.localizedName, nullableText) &&
        optional(titleContext.localizedNameLocked, isBoolean) &&
        optional(titleContext.coverImageLocked, isBoolean))) &&
    Object.values(value.fields).every(isRecordedValue)
  );
}

/** Read a stored snapshot. These rows are written only by this app, so a malformed one throws. */
export function parseMetadataSnapshot(json: string): MetadataSnapshot {
  const value = parseJson(json);
  if (!isMetadataSnapshot(value))
    throw new Error("Stored metadata snapshot is malformed");
  return value;
}

/** Read a stored list of field names; anything that is not one reads as no fields. */
export function parseFieldList(json: string): string[] {
  const value = parseJson(json);
  return isStringArray(value) ? value : [];
}

export interface MetadataHistoryEntry {
  id: string;
  sequence: number;
  origin: string;
  status: string;
  createdAt: string;
  finishedAt: string | null;
  fields: string[];
  changedFields: string[];
  message: string | null;
  jobId: number | null;
  restoredFromOperationId: string | null;
}
export interface ArchiveHistory {
  id: number;
  target: string;
  status: string;
  beforePresent: boolean;
  afterPresent: boolean | null;
  changes: { field: string; before: RecordedValue; after?: RecordedValue }[];
}
export interface MetadataHistoryDetail extends MetadataHistoryEntry {
  covers?: CoverHistory;
  before: MetadataSnapshot;
  after: MetadataSnapshot | null;
  archives: ArchiveHistory[];
  restoreAvailability: {
    before: RestoreFieldAvailability[];
    after: RestoreFieldAvailability[];
  };
  availability: {
    metadata: string;
    archives: string;
    covers: string;
    restore: string;
  };
}
