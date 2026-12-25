import type { DoujinSource } from "../../../../server/src/contracts/doujin";
import type { DismissReason } from "../../../../server/src/contracts/recommendationFeedback";
import type {
  DismissReply,
  LibraryArchiveSearchReply,
  RecommendationFeedback,
  RecommendationLibrary,
  RecommendationSet,
  RecommendationSettings,
  SaveRecommendationFeedbackReply,
} from "../../../../server/src/contracts/replies";
import {
  type RequestSignalOption,
  request,
  requestGet,
  requestRefresh,
} from "./core";

export type {
  RecommendationItem,
  RecommendationSet,
  RecommendationSettings,
  RecommendationFeedback,
} from "../../../../server/src/contracts/replies";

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
  requestRefresh<RecommendationSet>("/recommendations", options);

/** Re-roll today's picks with a fresh seed. */
export const refreshRecommendations = () =>
  request<RecommendationSet>("/recommendations/refresh", {
    method: "POST",
  });

/** Exclude a gallery from recommendations, optionally linking it to a local .cbz archive. */
export const dismissGallery = (body: {
  source: DoujinSource;
  galleryId: string;
  reason: DismissReason;
  archivePath?: string;
}) =>
  request<DismissReply>("/recommendations/dismiss", {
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
  return requestGet<LibraryArchiveSearchReply>(
    `/recommendations/library-archives${query}`,
    options
  );
};

/** Reallow a previously dismissed gallery. */
export const undoDismissGallery = (body: {
  source: DoujinSource;
  galleryId: string;
}) =>
  request<RecommendationSet>("/recommendations/undo-dismiss", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const recommendationSettings = (options?: RequestSignalOption) =>
  requestGet<RecommendationSettings>("/recommendations/settings", options);

export const recommendationFeedback = (options?: RequestSignalOption) =>
  requestGet<RecommendationFeedback>("/recommendations/feedback", options);

export const saveRecommendationFeedback = (body: FeedbackRequest) =>
  request<SaveRecommendationFeedbackReply>("/recommendations/feedback", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const saveRecommendationSettings = (body: RecommendationSettings) =>
  request<RecommendationSettings>("/recommendations/settings", {
    method: "POST",
    body: JSON.stringify(body),
  });

/** Light Kavita library list (id + name) for the recommendation settings row. */
export const recommendationLibraries = (options?: RequestSignalOption) =>
  requestGet<RecommendationLibrary[]>("/recommendations/libraries", options);
