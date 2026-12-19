// Compatibility exports for callers that still use the original response guards.
export { isAuthStatus, isSignedIn } from "./api/responses/auth";
export { isOk, isQueuedJob } from "./api/responses/common";
export {
  isDoujinProvider,
  isDoujinSearchPage,
  isDoujinSuggestion,
  isDoujinGallery,
} from "./api/responses/doujin";
export {
  isDuplicateCheck,
  isDownloadedGallery,
  isDownloadEvent,
} from "./api/responses/downloads";
export { isDoujinSearchResult } from "./api/responses/gallery";
export {
  isHomeMatches,
  isHomeUpdates,
  isHomeActivity,
} from "./api/responses/home";
export { isJob, isJobLog } from "./api/responses/jobs";
export { isKavitaLibrary, isSeriesRow } from "./api/responses/libraries";
export { isMatchCandidate } from "./api/responses/matchCandidate";
export {
  isRecommendationSet,
  isRecommendationSettings,
  isRecommendationFeedback,
} from "./api/responses/recommendations";
export {
  isSeriesMatch,
  isKavitaSeriesMetadata,
  isKavitaSeriesView,
  isMatchOutcome,
} from "./api/responses/series";
export {
  isProviderInfo,
  isSettings,
  isLibraryPathMapping,
  isDownloaderSettings,
} from "./api/responses/settings";
