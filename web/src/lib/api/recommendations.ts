import type { DoujinSource } from "../../../../server/src/contracts/doujin";
import type { DismissReason } from "../../../../server/src/contracts/recommendationFeedback";
import {
  type RequestSignalOption,
  request,
  requestGet,
  requestRefresh,
} from "./core";
import type { DoujinSearchResult } from "./doujin";
import {
  isDismissReply,
  isLibraryArchiveSearchReply,
  isRecommendationSet,
  isRecommendationSettings,
  isRecommendationFeedback,
  isSaveRecommendationFeedbackReply,
  isRecommendationLibraryList,
} from "./responses/recommendations";

/** One pick in a daily recommendation set (a search result plus why it matched). */
export interface RecommendationItem extends DoujinSearchResult {
  /** Human-readable profile terms that matched this gallery, e.g. ["artist konboi", "tag solo"]. */
  reasons: string[];
}

/** The day's recommendation set (cached server-side per local date). */
export interface RecommendationSet {
  date: string;
  generatedAt: string;
  /** Whether picks came from taste matches, popularity, or both. */
  mode: "library" | "mixed" | "popular";
  profile: {
    artists: string[];
    tags: string[];
    series: string[];
    language: string | null;
  };
  items: RecommendationItem[];
  /** Number of least-recently-shown picks reused to keep the panel full. */
  repeatedCount: number;
  degradedReason: "same-day-pool-exhausted" | "insufficient-eligible" | null;
  /** Keys (`source:galleryId`) of every owned gallery — drives the owned badges. */
  ownedKeys: string[];
  /** Keys (`source:galleryId`) permanently excluded by recommendation feedback. */
  dismissedKeys: string[];
}

export interface RecommendationSettings {
  /** Kavita library ids excluded from the recommendation profile. */
  excludedLibraryIds: number[];
}

export interface RecommendationFeedback {
  liked: DoujinSearchResult[];
  mutedArtists: string[];
  mutedTags?: string[];
}
export interface FeedbackRequest {
  action:
    | "like"
    | "unlike"
    | "mute-artist"
    | "unmute-artist"
    | "mute-tag"
    | "unmute-tag";
  source: DoujinSource;
  galleryId: string;
  artist?: string;
  tag?: string;
}

/** Today's recommendation set (cached per local date server-side). */
export const recommendations = (options?: RequestSignalOption) =>
  requestRefresh(isRecommendationSet, "/recommendations", options);

/** Re-roll today's picks with a fresh seed. */
export const refreshRecommendations = () =>
  request(isRecommendationSet, "/recommendations/refresh", {
    method: "POST",
  });

/** One local .cbz archive the user can link an owned pick to. */
export interface LibraryArchiveOption {
  path: string;
  fileName: string;
  folder: string;
  title: string;
  artists: string[];
  pageCount?: number;
  suggested?: boolean;
}

export interface LibraryArchiveSearchReply {
  archives: LibraryArchiveOption[];
  total: number;
  suggestedCount: number;
}

/** The picks after a dismissal. */
export interface DismissReply extends RecommendationSet {
  /** For a gallery the user already has: the title of the closest owned copy, if any. */
  closestCopy?: string | null;
  /** The local archive this gallery was linked to, when the user chose one. */
  linkedArchive?: { path: string; fileName: string } | null;
}

/** Exclude a gallery from recommendations, optionally linking it to a local .cbz archive. */
export const dismissGallery = (body: {
  source: DoujinSource;
  galleryId: string;
  reason: DismissReason;
  archivePath?: string;
}) =>
  request(isDismissReply, "/recommendations/dismiss", {
    method: "POST",
    body: JSON.stringify(body),
  });

/** Local .cbz archives to choose from when linking an already-owned pick. */
export const recommendationLibraryArchives = (
  params: { source?: DoujinSource; galleryId?: string; q?: string },
  options?: RequestSignalOption
) => {
  const search = new URLSearchParams();
  if (params.source) search.set("source", params.source);
  if (params.galleryId) search.set("galleryId", params.galleryId);
  if (params.q) search.set("q", params.q);
  const query = search.size ? `?${search}` : "";
  return requestGet(
    isLibraryArchiveSearchReply,
    `/recommendations/library-archives${query}`,
    options
  );
};

/** Reallow a previously dismissed gallery. */
export const undoDismissGallery = (body: {
  source: DoujinSource;
  galleryId: string;
}) =>
  request(isRecommendationSet, "/recommendations/undo-dismiss", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const recommendationSettings = (options?: RequestSignalOption) =>
  requestGet(isRecommendationSettings, "/recommendations/settings", options);

export const recommendationFeedback = (options?: RequestSignalOption) =>
  requestGet(isRecommendationFeedback, "/recommendations/feedback", options);

export const saveRecommendationFeedback = (body: FeedbackRequest) =>
  request(isSaveRecommendationFeedbackReply, "/recommendations/feedback", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const saveRecommendationSettings = (body: RecommendationSettings) =>
  request(isRecommendationSettings, "/recommendations/settings", {
    method: "POST",
    body: JSON.stringify(body),
  });

/** Light Kavita library list (id + name) for the recommendation settings row. */
export const recommendationLibraries = (options?: RequestSignalOption) =>
  requestGet(
    isRecommendationLibraryList,
    "/recommendations/libraries",
    options
  );
