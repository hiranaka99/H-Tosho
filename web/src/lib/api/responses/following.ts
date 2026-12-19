import {
  isSuggestedFollow,
  isWatchedNewGallery,
  isWatchedSearch,
  isWatchedSearchFolder,
  isWatchedSearchSummary,
} from "../../../../../server/src/contracts/following";
import {
  arrayOf,
  isBoolean,
  isNumber,
  objectOf,
  optional,
} from "../../../../../server/src/contracts/guards";

export const isSuggestedFollowsReply = objectOf({
  items: arrayOf(isSuggestedFollow),
});

export const isWatchedSearchList = arrayOf(isWatchedSearch);
export const isWatchedSearchSummaryList = arrayOf(isWatchedSearchSummary);
export const isWatchedSearchFolderList = arrayOf(isWatchedSearchFolder);
export const isWatchedCheckStartReply = objectOf({
  id: isNumber,
  alreadyRunning: optional(isBoolean),
});

export const isWatchedNewGalleryList = arrayOf(isWatchedNewGallery);
