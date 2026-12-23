import { isDoujinSource } from "../../../../../server/src/contracts/doujin";
import {
  isBoolean,
  isNumber,
  isString,
  isStringArray,
  maybe,
  objectOf,
  optional,
  type Guard,
} from "../../../../../server/src/contracts/guards";
import type { DoujinSearchResult } from "../doujin";

export const doujinSearchResultFields = {
  source: isDoujinSource,
  galleryId: isString,
  title: isString,
  titleAlt: optional(isString),
  groups: optional(isStringArray),
  coverUrl: maybe(isString),
  tags: isStringArray,
  artists: isStringArray,
  language: maybe(isString),
  pageCount: maybe(isNumber),
  uploadedAt: maybe(isString),
  url: optional(isString),
  detailsPending: optional(isBoolean),
};
export const isDoujinSearchResult: Guard<DoujinSearchResult> = objectOf(
  doujinSearchResultFields
);
