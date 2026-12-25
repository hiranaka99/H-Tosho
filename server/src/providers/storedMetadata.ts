import {
  hasFields,
  isNumber,
  isRecord,
  isString,
  isStringArray,
  literal,
  parseJson,
  pickValid,
  readField,
} from "../contracts/guards.js";
import {
  isLanguageTitles,
  TITLE_LANGUAGES,
} from "../contracts/titleLanguage.js";
import {
  MEDIA_TYPES,
  PUBLICATION_STATUSES,
} from "../contracts/providerResults.js";
import type { SeriesMetadata, VolumeCover } from "./types.js";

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
  if (requireProvider && typeof value.providerId !== "string") return null;
  const seriesId = value.providerSeriesId;
  const covers = volumeCovers(value);
  return {
    providerId: "",
    providerSeriesId:
      typeof seriesId === "string" || typeof seriesId === "number"
        ? String(seriesId)
        : "",
    title: "",
    genres: [],
    tags: [],
    writers: [],
    artists: [],
    ...pickValid(value, {
      providerId: isString,
      title: isString,
      type: literal(...MEDIA_TYPES),
      titleOptions: isStringArray,
      titlesByLanguage: isLanguageTitles,
      appliedTitleFrom: literal(...TITLE_LANGUAGES, "picked"),
      year: isNumber,
      releaseDate: isString,
      summary: isString,
      coverUrl: isString,
      genres: isStringArray,
      tags: isStringArray,
      writers: isStringArray,
      artists: isStringArray,
      language: isString,
      status: literal(...PUBLICATION_STATUSES),
      url: isString,
    }),
    ...(covers ? { volumeCovers: covers } : {}),
  };
}
