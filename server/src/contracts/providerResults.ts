import {
  arrayOf,
  isBoolean,
  isNullableString,
  isNumber,
  isString,
  isStringArray,
  isStringRecord,
  literal,
  objectOf,
  optional,
  type Guard,
} from "./guards.js";
import { isLanguageTitles } from "./titleLanguage.js";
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
  sameWork: optional(isStringRecord),
  oneShot: optional(isBoolean),
  colored: optional(isBoolean),
});

export const isSeriesMetadata: Guard<SeriesMetadata> = objectOf({
  providerId: isString,
  providerSeriesId: isString,
  title: isString,
  type: optional(literal(...MEDIA_TYPES)),
  titleOptions: optional(isStringArray),
  titlesByLanguage: optional(isLanguageTitles),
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

/** The titles a provider match can write to one series (see services/titleChoices). */
export interface SeriesTitleChoices {
  /** Every title apply accepts, in display order: a labelled title precedes its plain provider title. */
  options: string[];
  /** Written when no title is selected, and preselected in the identify dialog. */
  defaultTitle: string;
  /** The Edition Label the series' labelled title choices keep or add from its tags, if any. */
  editionLabel: string | null;
  /** Why the series' Edition Label could not be kept, for the identify preview. */
  notice: string | null;
  /** The curator last applied a plain title, so the default drops the Edition Label. */
  plainTitleChosen: boolean;
  /** Keep current title is on for this series' library, so the dialog leaves Title unchecked. */
  keepCurrentTitle?: boolean;
}

export const isSeriesTitleChoices: Guard<SeriesTitleChoices> = objectOf({
  options: isStringArray,
  defaultTitle: isString,
  editionLabel: isNullableString,
  notice: isNullableString,
  plainTitleChosen: isBoolean,
  keepCurrentTitle: optional(isBoolean),
});

/** A candidate's metadata previewed for one series, with that series' title choices. */
export type SeriesCandidateMetadata = SeriesMetadata & {
  titleChoices: SeriesTitleChoices;
};

const hasTitleChoices = objectOf({ titleChoices: isSeriesTitleChoices });

export const isSeriesCandidateMetadata: Guard<SeriesCandidateMetadata> = (
  value,
  trail
): value is SeriesCandidateMetadata =>
  isSeriesMetadata(value, trail) && hasTitleChoices(value, trail);
