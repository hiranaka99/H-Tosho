import {
  arrayOf,
  isBoolean,
  isNumber,
  isString,
  isStringArray,
  literal,
  nullable,
  objectOf,
  optional,
  type Guard,
} from "../../../../../server/src/contracts/guards";
import type {
  DismissReply,
  LibraryArchiveSearchReply,
  RecommendationSet,
  RecommendationSettings,
  RecommendationFeedback,
} from "../recommendations";
import { doujinSearchResultFields, isDoujinSearchResult } from "./gallery";

const recommendationSetFields = {
  date: isString,
  generatedAt: isString,
  mode: literal("library", "mixed", "popular"),
  profile: objectOf({
    artists: isStringArray,
    tags: isStringArray,
    series: isStringArray,
    language: nullable(isString),
  }),
  items: arrayOf(
    objectOf({ ...doujinSearchResultFields, reasons: isStringArray })
  ),
  repeatedCount: isNumber,
  degradedReason: nullable(
    literal("same-day-pool-exhausted", "insufficient-eligible")
  ),
  ownedKeys: isStringArray,
  dismissedKeys: isStringArray,
};
export const isRecommendationSet: Guard<RecommendationSet> = objectOf(
  recommendationSetFields
);
export const isDismissReply: Guard<DismissReply> = objectOf({
  ...recommendationSetFields,
  closestCopy: optional(nullable(isString)),
  linkedArchive: optional(
    nullable(
      objectOf({
        path: isString,
        fileName: isString,
      })
    )
  ),
});

export const isLibraryArchiveSearchReply: Guard<LibraryArchiveSearchReply> =
  objectOf({
    archives: arrayOf(
      objectOf({
        path: isString,
        fileName: isString,
        folder: isString,
        title: isString,
        artists: isStringArray,
        pageCount: optional(isNumber),
        suggested: optional(isBoolean),
      })
    ),
    total: isNumber,
    suggestedCount: isNumber,
  });

export const isRecommendationSettings: Guard<RecommendationSettings> = objectOf(
  { excludedLibraryIds: arrayOf(isNumber) }
);

export const isRecommendationFeedback: Guard<RecommendationFeedback> = objectOf(
  {
    liked: arrayOf(isDoujinSearchResult),
    mutedArtists: isStringArray,
    mutedTags: optional(isStringArray),
  }
);

export const isSaveRecommendationFeedbackReply = objectOf({
  feedback: isRecommendationFeedback,
  recommendations: isRecommendationSet,
});
const isRecommendationLibraryItem = objectOf({
  id: isNumber,
  name: isString,
});
export const isRecommendationLibraryList = arrayOf(isRecommendationLibraryItem);
