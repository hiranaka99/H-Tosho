import {
  arrayOf,
  isNumber,
  isString,
  isStringArray,
  literal,
  objectOf,
  optional,
  type Guard,
} from "./guards.js";
import type { SearchResult, SeriesMetadata } from "../providers/types.js";

/** The media a provider search result can be (`MediaType`). */
export const MEDIA_TYPES = ["MANGA", "NOVEL", "COMIC", "WEBTOON"] as const;

// Guards for the unified provider model, which the server sends on to the web.

export const isSearchResult: Guard<SearchResult> = objectOf({
  providerId: isString,
  providerSeriesId: isString,
  title: isString,
  altTitles: optional(isStringArray),
  type: literal(...MEDIA_TYPES),
  year: optional(isNumber),
  coverUrl: optional(isString),
  summary: optional(isString),
});

export const isSeriesMetadata: Guard<SeriesMetadata> = objectOf({
  providerId: isString,
  providerSeriesId: isString,
  title: isString,
  titleOptions: optional(isStringArray),
  year: optional(isNumber),
  releaseDate: optional(isString),
  summary: optional(isString),
  coverUrl: optional(isString),
  genres: isStringArray,
  tags: isStringArray,
  writers: isStringArray,
  artists: isStringArray,
  readingDirection: optional(literal("LTR", "RTL", "TBR")),
  language: optional(isString),
  status: optional(
    literal("ONGOING", "COMPLETED", "HIATUS", "CANCELLED", "UNKNOWN")
  ),
  url: optional(isString),
  volumeCovers: optional(
    arrayOf(objectOf({ number: isNumber, url: isString }))
  ),
});
