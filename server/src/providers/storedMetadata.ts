import {
  hasFields,
  isOneOf,
  isStringArray,
  parseJson,
  readField,
} from "../contracts/guards.js";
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
 * other field without its documented type is dropped. Text that is not a
 * metadata record gives null.
 */
export function parseStoredSeriesMetadata(
  json: string | null | undefined
): SeriesMetadata | null {
  const value = parseJson(json);
  if (!hasFields(value, { providerId: "string" })) return null;
  const seriesId = readField(value, "providerSeriesId");
  const title = readField(value, "title");
  const titleOptions = readField(value, "titleOptions");
  const year = readField(value, "year");
  const readingDirection = readField(value, "readingDirection");
  const status = readField(value, "status");
  const covers = volumeCovers(value);
  return {
    providerId: value.providerId,
    providerSeriesId:
      typeof seriesId === "string" || typeof seriesId === "number"
        ? String(seriesId)
        : "",
    title: typeof title === "string" ? title : "",
    ...(isStringArray(titleOptions) ? { titleOptions } : {}),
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
