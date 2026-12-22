import {
  hasFields,
  isOneOf,
  isRecord,
  isStringArray,
  parseJson,
  readField,
} from "../contracts/guards.js";
import {
  isLanguageTitles,
  TITLE_LANGUAGES,
} from "../contracts/titleLanguage.js";
import { MEDIA_TYPES } from "../contracts/providerResults.js";
import type { SeriesMetadata, VolumeCover } from "./types.js";

const READING_DIRECTIONS = ["LTR", "RTL", "TBR"] as const;
const PUBLICATION_STATUSES = [
  "ONGOING",
  "COMPLETED",
  "HIATUS",
  "CANCELLED",
  "UNKNOWN",
] as const;

const optionalText = (value: unknown, key: string) => {
  const field = readField(value, key);
  return typeof field === "string" ? { [key]: field } : {};
};
const list = (value: unknown, key: string): string[] => {
  const field = readField(value, key);
  return isStringArray(field) ? field : [];
};

function volumeCovers(value: unknown): VolumeCover[] | undefined {
  const field = readField(value, "volumeCovers");
  if (!Array.isArray(field)) return undefined;
  return (field as unknown[]).flatMap((cover) =>
    hasFields(cover, { number: "number", url: "string" })
      ? [{ number: cover.number, url: cover.url }]
      : []
  );
}

/**
 * Provider metadata stored with a series match. Older rows may hold a numeric
 * provider series id or leave list fields out, so both are normalised; any
 * other field without its documented type is dropped. Text that is not an
 * object gives null, and so does one without a provider id when
 * `requireProvider` is set.
 */
export function parseStoredSeriesMetadata(
  json: string | null | undefined,
  { requireProvider = false } = {}
): SeriesMetadata | null {
  const value = parseJson(json);
  if (!isRecord(value)) return null;
  const providerId = readField(value, "providerId");
  if (requireProvider && typeof providerId !== "string") return null;
  const seriesId = readField(value, "providerSeriesId");
  const title = readField(value, "title");
  const type = readField(value, "type");
  const titleOptions = readField(value, "titleOptions");
  const titlesByLanguage = readField(value, "titlesByLanguage");
  const appliedTitleFrom = readField(value, "appliedTitleFrom");
  const year = readField(value, "year");
  const readingDirection = readField(value, "readingDirection");
  const status = readField(value, "status");
  const covers = volumeCovers(value);
  return {
    providerId: typeof providerId === "string" ? providerId : "",
    providerSeriesId:
      typeof seriesId === "string" || typeof seriesId === "number"
        ? String(seriesId)
        : "",
    title: typeof title === "string" ? title : "",
    ...(isOneOf(MEDIA_TYPES, type) ? { type } : {}),
    ...(isStringArray(titleOptions) ? { titleOptions } : {}),
    ...(isLanguageTitles(titlesByLanguage) ? { titlesByLanguage } : {}),
    ...(isOneOf([...TITLE_LANGUAGES, "picked"], appliedTitleFrom)
      ? { appliedTitleFrom }
      : {}),
    ...(typeof year === "number" ? { year } : {}),
    ...optionalText(value, "releaseDate"),
    ...optionalText(value, "summary"),
    ...optionalText(value, "coverUrl"),
    genres: list(value, "genres"),
    tags: list(value, "tags"),
    writers: list(value, "writers"),
    artists: list(value, "artists"),
    ...(isOneOf(READING_DIRECTIONS, readingDirection)
      ? { readingDirection }
      : {}),
    ...optionalText(value, "language"),
    ...(isOneOf(PUBLICATION_STATUSES, status) ? { status } : {}),
    ...optionalText(value, "url"),
    ...(covers ? { volumeCovers: covers } : {}),
  };
}
