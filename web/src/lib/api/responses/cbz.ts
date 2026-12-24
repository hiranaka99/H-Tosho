import {
  anyOf,
  arrayOf,
  isBoolean,
  isNumber,
  isString,
  isStringArray,
  isStringRecord,
  nullable,
  objectOf,
  optional,
} from "../../../../../server/src/contracts/guards";

export const isCbzRootsReply = objectOf({ roots: isStringArray });
export const isCbzBrowseReply = objectOf({
  path: isString,
  parent: nullable(isString),
  dirs: isStringArray,
  files: isStringArray,
});
export const isCbzComicInfoReply = objectOf({
  path: isString,
  hasEntry: isBoolean,
  fields: isStringRecord,
  order: isStringArray,
  raw: nullable(isString),
});
export const isCbzSeriesFilesReply = objectOf({
  seriesId: isNumber,
  name: isString,
  dir: nullable(isString),
  reason: nullable(isString),
  files: isStringArray,
  unlisted: isStringArray,
  chapterNumbers: isStringRecord,
  firstImages: optional(nullable(isStringArray)),
});
const isNull = (value: unknown): value is null => value === null;
/** Nothing may be deleted, and why. */
const isDeletionRefusal = objectOf({ dir: isNull, reason: isString });
export const isSeriesDeletionReply = anyOf(
  isDeletionRefusal,
  objectOf({
    dir: isString,
    reason: isNull,
    own: isNumber,
    sideFiles: isNumber,
    unlisted: isNumber,
    wholeFolder: isBoolean,
  })
);
export const isDeletableArchivesReply = anyOf(
  isDeletionRefusal,
  objectOf({
    dir: isString,
    reason: isNull,
    files: arrayOf(objectOf({ path: isString, name: isString })),
    unlisted: isNumber,
    onlyFile: isBoolean,
  })
);
export const isCbzImagesReply = objectOf({
  path: isString,
  images: isStringArray,
});
