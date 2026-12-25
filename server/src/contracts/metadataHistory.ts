import type { RestoreFieldAvailability } from "./metadataRestore.js";
import {
  isBoolean,
  isNullableString,
  isNumber,
  isString,
  isStringArray,
  maybe,
  objectOf,
  optional,
  parseJson,
  readField,
  recordOf,
  type Guard,
} from "./guards.js";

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
    coverFingerprint?: string;
    coverImageLocked?: boolean;
  };
  fields: Record<string, RecordedValue>;
}
export const isRecordedValue: Guard<RecordedValue> = objectOf({
  present: isBoolean,
  nativeLocked: optional(isBoolean),
});

/** Whether `source` has `key`, its value, and its native lock when it reports one. */
export function recordedCell(
  source: object,
  key: string,
  lock?: string
): RecordedValue {
  const nativeLocked = lock ? readField(source, lock) : undefined;
  return {
    present: Object.hasOwn(source, key),
    ...(Object.hasOwn(source, key) ? { value: readField(source, key) } : {}),
    ...(typeof nativeLocked === "boolean" ? { nativeLocked } : {}),
  };
}

/** A metadata snapshot as this app records it in history and restore plans. */
export const isMetadataSnapshot: Guard<MetadataSnapshot> = objectOf({
  series: objectOf({
    id: isNumber,
    libraryId: isNumber,
    name: isNullableString,
    folderPath: maybe(isString),
  }),
  installationId: optional(isString),
  titleContext: optional(
    objectOf({
      sortName: maybe(isString),
      sortNameLocked: optional(isBoolean),
      localizedName: maybe(isString),
      localizedNameLocked: optional(isBoolean),
      coverFingerprint: optional(isString),
      coverImageLocked: optional(isBoolean),
    })
  ),
  fields: recordOf(isRecordedValue),
});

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
  before: MetadataSnapshot;
  after: MetadataSnapshot | null;
  archives: ArchiveHistory[];
  restoreAvailability: {
    before: RestoreFieldAvailability[];
    after: RestoreFieldAvailability[];
  };
}
