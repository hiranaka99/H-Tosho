import {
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
  chapterNumbers: isStringRecord,
  firstImages: optional(nullable(isStringArray)),
});
export const isSeriesDeletionReply = objectOf({
  seriesId: isNumber,
  dir: nullable(isString),
  reason: nullable(isString),
  files: arrayOf(objectOf({ path: isString, name: isString })),
  count: isNumber,
  unlisted: isNumber,
  onlyFile: isBoolean,
  wholeFolder: isBoolean,
});
export const isCbzImagesReply = objectOf({
  path: isString,
  images: isStringArray,
});
