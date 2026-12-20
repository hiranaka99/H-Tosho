/** Pure metadata rules shared by preview and application. No I/O dependencies. */
import { arrayOf, isNumber, isOneOf, objectOf, type Guard } from "./guards.js";

export enum KavitaPublicationStatus {
  Ongoing = 0,
  Hiatus = 1,
  Completed = 2,
  Cancelled = 3,
  Ended = 4,
}

export const PUBLICATION_STATUS = {
  ONGOING: KavitaPublicationStatus.Ongoing,
  HIATUS: KavitaPublicationStatus.Hiatus,
  COMPLETED: KavitaPublicationStatus.Completed,
  CANCELLED: KavitaPublicationStatus.Cancelled,
  UNKNOWN: undefined,
} as const;
export const SYNC_FIELDS = [
  "title",
  "summary",
  "genres",
  "tags",
  "writers",
  "artists",
  "releaseDate",
  "language",
  "status",
  "url",
] as const;
export type SyncField = (typeof SYNC_FIELDS)[number];
/** The Kavita metadata key each sync field writes. */
export const EXCLUDABLE_FIELDS = {
  title: "name",
  summary: "summary",
  genres: "genres",
  tags: "tags",
  writers: "writers",
  artists: "artists",
  releaseDate: "releaseYear",
  language: "language",
  status: "publicationStatus",
  url: "webLinks",
} as const satisfies Record<SyncField, string>;
export type ProtectedField = SyncField | "cover";
export const PROTECTABLE_FIELDS: ProtectedField[] = [...SYNC_FIELDS, "cover"];
/** Short labels for reporting Protected Fields a sync kept untouched. */
export const PROTECTED_FIELD_LABELS: Record<ProtectedField, string> = {
  title: "Title",
  summary: "Description",
  genres: "Genres",
  tags: "Tags",
  writers: "Writers",
  artists: "Artists",
  releaseDate: "Release year",
  language: "Language",
  status: "Publication status",
  url: "Source URL",
  cover: "Cover",
};
/** "Kept protected: Title, Cover", or null when nothing was held back. */
export function describeKeptProtected(
  fields: readonly ProtectedField[]
): string | null {
  if (!fields.length) return null;
  return `Kept protected: ${fields
    .map((field) => PROTECTED_FIELD_LABELS[field])
    .join(", ")}`;
}
export function isProtectedField(value: unknown): value is ProtectedField {
  return isOneOf(PROTECTABLE_FIELDS, value);
}
export interface FieldPolicy {
  lockedFields: ProtectedField[];
  revision: number;
}

export const isFieldPolicy: Guard<FieldPolicy> = objectOf({
  lockedFields: arrayOf(isProtectedField),
  revision: isNumber,
});

export function releaseYear(meta: {
  year?: number;
  releaseDate?: string;
}): number | undefined {
  if (meta.year && meta.year >= 1 && meta.year <= 9999) return meta.year;
  const year = Number(meta.releaseDate?.slice(0, 4));
  return year >= 1 && year <= 9999 ? year : undefined;
}

export function mergeTagLists(
  existing: readonly string[],
  incoming: readonly string[]
): string[] {
  const seen = new Set<string>();
  return [...existing, ...incoming].flatMap((raw) => {
    const tag = raw.trim(),
      key = tag.toLowerCase();
    if (!tag || seen.has(key)) return [];
    seen.add(key);
    return [tag];
  });
}

export function selectMetadataFields<T extends object>(
  payload: T,
  excluded: readonly string[]
): T {
  const selected = { ...payload };
  for (const field of excluded) {
    if (isOneOf(SYNC_FIELDS, field))
      Reflect.deleteProperty(selected, EXCLUDABLE_FIELDS[field]);
  }
  return selected;
}
