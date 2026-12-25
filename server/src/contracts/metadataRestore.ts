import {
  isRecordedValue,
  type MetadataSnapshot,
  type RecordedValue,
} from "./metadataHistory.js";
import { SYNC_FIELDS, type SyncField } from "./metadata.js";
import {
  arrayOf,
  isOneOf,
  isRecord,
  isString,
  parseJson,
  readField,
} from "./guards.js";

/** Title requires complete accessible archive inventory. */
export const RESTORABLE_METADATA_FIELDS = SYNC_FIELDS;
export type RestorableMetadataField = SyncField;
export type RestoreSnapshotSide = "before" | "after";
export const RESTORE_FIELD_MAPPINGS = {
  title: { key: "name", lock: "nameLocked" },
  summary: { key: "summary", lock: "summaryLocked" },
  genres: { key: "genres", lock: "genresLocked" },
  tags: { key: "tags", lock: "tagsLocked" },
  writers: { key: "writers", lock: "writerLocked" },
  artists: { key: "pencillers", lock: "pencillerLocked" },
  releaseDate: { key: "releaseYear", lock: "releaseYearLocked" },
  language: { key: "language", lock: "languageLocked" },
  status: { key: "publicationStatus", lock: "publicationStatusLocked" },
  url: { key: "webLinks" },
} as const;

export function isRestorableMetadataField(
  value: unknown
): value is RestorableMetadataField {
  return isOneOf(RESTORABLE_METADATA_FIELDS, value);
}

/** Compare list contents, not transient Kavita IDs or ordering; retain null/absence/text distinctions. */
export function metadataValueKey(
  cell: RecordedValue | undefined,
  includeLock = true
): string {
  if (!cell) return "uncaptured";
  const value = Array.isArray(cell.value)
    ? (cell.value as unknown[])
        .map((item): unknown => {
          if (item && typeof item === "object")
            return readField(item, "name") ?? readField(item, "title");
          return item;
        })
        .toSorted((a, b) =>
          (JSON.stringify(a) ?? "undefined").localeCompare(
            JSON.stringify(b) ?? "undefined"
          )
        )
    : cell.value;
  return JSON.stringify({
    present: cell.present,
    ...(cell.present ? { value } : {}),
    ...(includeLock && cell.nativeLocked !== undefined
      ? { nativeLocked: cell.nativeLocked }
      : {}),
  });
}

/** Actual changes include native locks and fields outside the intended patch. */
export function changedMetadataFields(
  before: MetadataSnapshot | null | undefined,
  after: MetadataSnapshot | null | undefined
): string[] {
  if (!before || !after) return [];
  return Object.keys(before.fields).filter(
    (field) =>
      metadataValueKey(before.fields[field]) !==
      metadataValueKey(after.fields[field])
  );
}

/** Whether Kavita stores this value unchanged; it trims, normalizes or ignores the others. */
function representable(field: RestorableMetadataField, value: unknown) {
  switch (field) {
    case "genres":
    case "tags":
    case "writers":
    case "artists": {
      if (!Array.isArray(value)) return false;
      const key = field === "genres" || field === "tags" ? "title" : "name";
      const names = (value as unknown[]).map((item): unknown =>
        typeof item === "string" ? item : readField(item, key)
      );
      return (
        names.every(
          (name) => isString(name) && !!name && name.trim() === name
        ) && new Set(names).size === names.length
      );
    }
    case "releaseDate":
      // Kavita 0.9's NumberHelper.IsValidYear ignores years below 1000;
      // releaseYear is also a non-nullable .NET Int32.
      return (
        Number.isInteger(value) &&
        Number(value) >= 1000 &&
        Number(value) <= 2_147_483_647
      );
    case "status":
      return (
        Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 4
      );
    case "title":
      return (
        isString(value) &&
        !!value &&
        value.trim() === value &&
        !/[\u0000-\u001f]/.test(value)
      );
    case "summary":
      return isString(value) && value.trim() === value;
    case "url":
      return (
        isString(value) &&
        value
          .split(",")
          .filter((part) => part.length > 0)
          .map((part) => part.trim())
          .join(",") === value
      );
    case "language":
      break;
  }
  return isString(value);
}

/** Only values representable by Kavita's metadata endpoint can be promised exactly. */
export function getMetadataRestoreFieldAvailability(
  field: string,
  cell: RecordedValue | undefined
): RestoreFieldAvailability {
  const mapping = isRestorableMetadataField(field)
    ? RESTORE_FIELD_MAPPINGS[field]
    : undefined;
  const nativeLockAvailable =
    !!mapping && "lock" in mapping && typeof cell?.nativeLocked === "boolean";
  const unavailable = (reason: string): RestoreFieldAvailability => ({
    field,
    available: false,
    reason,
    nativeLockAvailable,
  });
  if (!isRestorableMetadataField(field))
    return unavailable("This field cannot be restored here.");
  if (!cell || (cell.present && !Object.hasOwn(cell, "value")))
    return unavailable("This value was not saved.");
  if (!cell.present || cell.value === null)
    return unavailable("This field was empty, and Kavita cannot clear it.");
  if (!representable(field, cell.value))
    return unavailable("Kavita cannot store this exact value.");
  return { field, available: true, reason: null, nativeLockAvailable };
}

export interface RestorePreviewRequest {
  snapshot: RestoreSnapshotSide;
  fields: RestorableMetadataField[];
  nativeLockFields?: RestorableMetadataField[];
  archives?: ArchiveRestoreSelection[];
}
export interface ArchiveRestoreSelection {
  id: number;
  mode: "fields" | "document";
  fields?: string[];
}
export interface ArchiveRestorePreview {
  id: number | null;
  target: string;
  mode: "fields" | "document" | "title";
  available: boolean;
  reason: string | null;
  laterEdit: boolean;
  changes: {
    field: string;
    current: RecordedValue;
    restoreTo: RecordedValue;
  }[];
}
export interface RestoreFieldAvailability {
  field: string;
  available: boolean;
  reason: string | null;
  nativeLockAvailable: boolean;
}
export interface MetadataRestorePreview {
  id: string;
  operationId: string;
  seriesId: number;
  snapshot: RestoreSnapshotSide;
  expiresAt: string;
  policyRevision: number;
  requestedFields: RestorableMetadataField[];
  effectiveFields: RestorableMetadataField[];
  nativeLockFields: RestorableMetadataField[];
  fields: {
    field: RestorableMetadataField;
    current: RecordedValue;
    restoreTo: RecordedValue;
    protected: boolean;
    available: boolean;
    reason: string | null;
    laterEdit: boolean;
  }[];
  conflicts: string[];
  canRestore: boolean;
  archives?: ArchiveRestorePreview[];
}
export interface RestoreMetadataCommand {
  seriesId: number;
  connectionKey: string;
  planId: string;
}
export type MetadataRestoreResult = {
  restored: RestorableMetadataField[];
  restoredArchives?: number;
  operationId: string;
};
export interface ExactMetadataRestoreOptions {
  expected: MetadataSnapshot;
  nativeLockFields: RestorableMetadataField[];
  checkCancelled?: () => void;
}
export type ExactMetadataRestoreValues = Partial<
  Record<RestorableMetadataField, RecordedValue>
>;

function isExactRestoreValues(
  value: unknown
): value is ExactMetadataRestoreValues {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([field, cell]) =>
        isRestorableMetadataField(field) && isRecordedValue(cell)
    )
  );
}

/** Read the exact values a stored preview or plan restores; a malformed record throws. */
export function parseExactRestoreValues(
  json: string
): ExactMetadataRestoreValues {
  const value = parseJson(json);
  if (!isExactRestoreValues(value))
    throw new Error("Stored restore values are malformed");
  return value;
}

/** A list of restorable metadata fields, such as a plan's native-lock fields. */
export const isRestorableFieldList = arrayOf(isRestorableMetadataField);

/** Read a stored list of restorable fields; a malformed list throws. */
export function parseRestorableFieldList(
  json: string
): RestorableMetadataField[] {
  const value = parseJson(json);
  if (!isRestorableFieldList(value))
    throw new Error("Stored restore field list is malformed");
  return value;
}

export function titleRestoreCapability(
  context: MetadataSnapshot["titleContext"]
): string | null {
  if (
    !context ||
    typeof context.sortNameLocked !== "boolean" ||
    typeof context.localizedNameLocked !== "boolean" ||
    typeof context.coverImageLocked !== "boolean"
  ) {
    return "Kavita did not return the sort-name, localized-name and cover locks needed to preserve unrelated title settings.";
  }
  if (
    ![context.sortName, context.localizedName].every(
      (value) =>
        value === null || (typeof value === "string" && value.trim() === value)
    )
  ) {
    return "Current sort/localized names are missing or would be normalized by Kavita; an exact title restore is unavailable.";
  }
  return null;
}
