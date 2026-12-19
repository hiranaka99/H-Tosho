// Compatibility facade. New callers should import endpoints directly from ./api/<domain>.
import * as appUpdates from "./api/appUpdates";
import * as artists from "./api/artists";
import * as auth from "./api/auth";
import * as betterEditions from "./api/betterEditions";
import * as cbz from "./api/cbz";
import * as doujin from "./api/doujin";
import * as downloadApi from "./api/downloads";
import * as ehentai from "./api/ehentai";
import * as fieldPolicy from "./api/fieldPolicy";
import * as following from "./api/following";
import * as home from "./api/home";
import * as jobs from "./api/jobs";
import * as libraries from "./api/libraries";
import * as mergeProtection from "./api/mergeProtection";
import * as metadata from "./api/metadata";
import * as recommendations from "./api/recommendations";
import * as series from "./api/series";
import * as settings from "./api/settings";

export {
  ApiError,
  type GetRequestOptions,
  type RequestSignalOption,
} from "./api/core";
export type {
  AppUpdateStatus,
  DockerReplacementReason,
  DockerReplacementReasonCode,
  DockerUpdateGuidance,
  InstallMode,
  UpdateJobPhase,
  UpdateProgress,
  UpdateReleaseInfo,
} from "./api/appUpdates";
export type {
  ArtistProviderId,
  ProviderArtist,
  ArtistSearchPage,
  ArtistWorksPage,
} from "./api/artists";
export type { AuthStatus } from "./api/auth";
export type {
  DoujinProvider,
  DoujinSearchResult,
  DoujinSuggestion,
  DoujinGallery,
  DoujinSource,
  EhentaiSite,
  PublicDoujinSearchResult,
  GalleryVariant,
  ProviderSearchStatus,
  ProviderLaneStatus,
  UnifiedSearchEntry,
  UnifiedSearchPage,
  UnifiedSearchProgress,
  DoujinSort,
  DoujinSortOption,
  UnifiedSort,
} from "./api/doujin";
export type {
  DownloadEvent,
  DuplicateMatch,
  DuplicateReport,
  DuplicateCheck,
  DownloadedGallery,
  DownloadStatus,
  DownloadTask,
  DownloadLibraryState,
  DownloadHistoryPage,
} from "./api/downloads";
export type {
  EhentaiAccountView,
  EhentaiSessionInput,
  EhentaiSiteAccess,
} from "./api/ehentai";
export type { SuggestedFollow } from "./api/following";
export type {
  MatchSuggestion,
  HomeMatches,
  HomeUpdates,
  HomeActivity,
  MatchUpdate,
  MatchUpdateChange,
} from "./api/home";
export type { Job, JobLog } from "./api/jobs";
export type {
  KavitaConnection,
  KavitaLibrary,
  SeriesRow,
  KavitaStatus,
  SaveConnectionReply,
} from "./api/libraries";
export type {
  RecommendationItem,
  RecommendationSet,
  RecommendationSettings,
  RecommendationFeedback,
  FeedbackRequest,
} from "./api/recommendations";
export type {
  SeriesMatch,
  KavitaTag,
  KavitaPerson,
  KavitaSeriesMetadata,
  KavitaSeriesView,
  SearchResult,
  MatchCandidate,
  MatchOutcome,
  SeriesMetadata,
} from "./api/series";
export type {
  ProviderInfo,
  Settings,
  DownloaderSettings,
  LibraryPathMapping,
} from "./api/settings";

const { duplicateCheckOf, ...downloads } = downloadApi;
export { duplicateCheckOf };

export const api = {
  ...appUpdates,
  ...artists,
  ...auth,
  ...betterEditions,
  ...cbz,
  ...doujin,
  ...downloads,
  ...ehentai,
  ...fieldPolicy,
  ...following,
  ...home,
  ...jobs,
  ...libraries,
  ...mergeProtection,
  ...metadata,
  ...recommendations,
  ...series,
  ...settings,
};
