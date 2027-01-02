/** Pure metadata rules shared by preview and application. No I/O dependencies. */
import { isOneOf } from "./guards.js";

export const KavitaPublicationStatus = {
  Ongoing: 0,
  Hiatus: 1,
  Completed: 2,
  Cancelled: 3,
  Ended: 4,
} as const;

export type KavitaPublicationStatus =
  (typeof KavitaPublicationStatus)[keyof typeof KavitaPublicationStatus];

export const PUBLICATION_STATUS_LABELS: Record<
  KavitaPublicationStatus,
  string
> = {
  [KavitaPublicationStatus.Ongoing]: "Ongoing",
  [KavitaPublicationStatus.Hiatus]: "Hiatus",
  [KavitaPublicationStatus.Completed]: "Completed",
  [KavitaPublicationStatus.Cancelled]: "Cancelled",
  [KavitaPublicationStatus.Ended]: "Ended",
};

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

export function releaseYear(meta: {
  year?: number;
  releaseDate?: string;
}): number | undefined {
  if (meta.year && meta.year >= 1 && meta.year <= 9999) return meta.year;
  const year = Number(meta.releaseDate?.slice(0, 4));
  return year >= 1 && year <= 9999 ? year : undefined;
}

/** The names trimmed, without blanks, each once whatever its case; the first spelling stays. */
export function distinctNames(
  names: readonly (string | null | undefined)[]
): string[] {
  const seen = new Set<string>();
  return names.flatMap((raw) => {
    const name = raw?.trim();
    if (!name || seen.has(name.toLowerCase())) return [];
    seen.add(name.toLowerCase());
    return [name];
  });
}

/** The links in Kavita's `webLinks`, a comma-separated list. */
export const splitWebLinks = (webLinks: string | null | undefined): string[] =>
  (webLinks ?? "")
    .split(/[\n,]+/)
    .map((link) => link.trim())
    .filter(Boolean);

export const isSameLink = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Kavita's `webLinks` with the match's own link in it. It takes the place of
 * the link of the match it replaces, and every other link stays.
 */
export function mergeWebLinks(
  webLinks: string | null | undefined,
  link: string,
  replacedLink?: string
): string {
  const links = splitWebLinks(webLinks).filter(
    (other) =>
      isSameLink(other, link) ||
      replacedLink === undefined ||
      !isSameLink(other, replacedLink)
  );
  return (
    links.some((other) => isSameLink(other, link)) ? links : [link, ...links]
  ).join(",");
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

/** An automatic match scoring below this is listed for review. */
export const REVIEW_THRESHOLD = 0.8;
