import {
  isDoujinSource,
  isEhentaiSite,
} from "../../../../../server/src/contracts/doujin";
import { DOUJIN_SORTS } from "../../../../../server/src/contracts/doujinProviders/types";
import {
  arrayOf,
  isNumber,
  isString,
  isStringArray,
  literal,
  maybe,
  nullable,
  objectOf,
  optional,
  type Guard,
  anyOf,
} from "../../../../../server/src/contracts/guards";
import type {
  DoujinProvider,
  DoujinSuggestion,
  DoujinGallery,
} from "../doujin";
import { isDoujinSearchResult } from "./gallery";

export const isDoujinProvider: Guard<DoujinProvider> = objectOf({
  id: isDoujinSource,
  name: isString,
  color: isString,
  sorts: optional(
    arrayOf(objectOf({ value: literal(...DOUJIN_SORTS), label: isString }))
  ),
  paging: optional(literal("offset", "cursor")),
  site: optional(isEhentaiSite),
  displayName: optional(isString),
});

/** A search page; older servers answered with the bare list. */
export const isDoujinSearchPage = anyOf(
  objectOf({ items: arrayOf(isDoujinSearchResult), total: isNumber }),
  arrayOf(isDoujinSearchResult)
);

export const isDoujinSuggestion: Guard<DoujinSuggestion> = objectOf({
  source: isDoujinSource,
  type: isString,
  name: isString,
  count: optional(isNumber),
  filter: optional(isString),
  url: optional(isString),
});

const optionalTexts = optional(isStringArray);
export const isDoujinGallery: Guard<DoujinGallery> = objectOf({
  source: isDoujinSource,
  galleryId: isString,
  title: isString,
  coverUrl: maybe(isString),
  language: maybe(isString),
  series: maybe(isString),
  artists: isStringArray,
  tags: isStringArray,
  tagNamespaces: optional(arrayOf(nullable(isString))),
  groups: optionalTexts,
  characters: optionalTexts,
  parodies: optionalTexts,
  titleAlt: optional(isString),
  genres: optionalTexts,
  pageCount: isNumber,
  previewPages: isStringArray,
  previewFallbacks: optional(arrayOf(nullable(isString))),
  url: optional(isString),
  uploadedAt: maybe(isString),
});

export const isDoujinProviderList = arrayOf(isDoujinProvider);
export const isDoujinSearchResultList = arrayOf(isDoujinSearchResult);
export const isDoujinSuggestionList = arrayOf(isDoujinSuggestion);
