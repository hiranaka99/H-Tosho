import type { DoujinSource } from "../../../../server/src/contracts/doujin";
import type {
  DismissReason,
  FeedbackAction,
} from "../../../../server/src/contracts/recommendationFeedback";
import type {
  DismissReply,
  LibraryArchiveSearchReply,
  RecommendationFeedback,
  RecommendationSet,
  RecommendationSettings,
  SaveRecommendationFeedbackReply,
} from "../../../../server/src/contracts/replies";
import {
  type GetRequestOptions,
  requestGet,
  requestRefresh,
  send,
} from "./core";
import { queryKeys } from "../queryKeys";

export type {
  RecommendationItem,
  RecommendationSet,
  RecommendationSettings,
  RecommendationFeedback,
} from "../../../../server/src/contracts/replies";

export interface FeedbackRequest {
  action: FeedbackAction;
  source: DoujinSource;
  galleryId: string;
  artist?: string;
  tag?: string;
}

/** Today's recommendation set (cached per local date server-side). */
export const recommendations = (options?: GetRequestOptions) =>
  requestRefresh<RecommendationSet>("/recommendations", options);

/** Load once when the authenticated app opens; all pages share the same picks. */
export const recommendationQuery = {
  queryKey: queryKeys.recommendations(),
  queryFn: recommendations,
  staleTime: Infinity,
  gcTime: Infinity,
  refetchOnMount: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  refetchInterval: false as const,
  retry: false as const,
  retryOnMount: false,
};

/** Re-roll today's picks with a fresh seed. */
export const refreshRecommendations = () =>
  send<RecommendationSet>("POST", "/recommendations/refresh");

/** Exclude a gallery from recommendations, optionally linking it to a local .cbz archive. */
export const dismissGallery = (body: {
  source: DoujinSource;
  galleryId: string;
  reason: DismissReason;
  archivePath?: string;
}) => send<DismissReply>("POST", "/recommendations/dismiss", body);

/** Local .cbz archives to choose from when linking an already-owned pick. */
export const recommendationLibraryArchives = (
  params: { source?: DoujinSource; galleryId?: string; q?: string },
  options?: GetRequestOptions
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

export const undoDismissGallery = (body: {
  source: DoujinSource;
  galleryId: string;
}) => send<RecommendationSet>("POST", "/recommendations/undo-dismiss", body);

export const recommendationSettings = (options?: GetRequestOptions) =>
  requestGet<RecommendationSettings>("/recommendations/settings", options);

export const recommendationFeedback = (options?: GetRequestOptions) =>
  requestGet<RecommendationFeedback>("/recommendations/feedback", options);

export const saveRecommendationFeedback = (body: FeedbackRequest) =>
  send<SaveRecommendationFeedbackReply>(
    "POST",
    "/recommendations/feedback",
    body
  );

export const saveRecommendationSettings = (body: RecommendationSettings) =>
  send<RecommendationSettings>("POST", "/recommendations/settings", body);
