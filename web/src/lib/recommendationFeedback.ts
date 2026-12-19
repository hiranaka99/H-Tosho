import type { DoujinSearchResult } from "./api/doujin";
import type {
  FeedbackRequest,
  RecommendationFeedback,
  RecommendationSet,
} from "./api/recommendations";
import {
  applyFeedback,
  normalizeArtist,
  normalizeTag,
} from "../../../server/src/contracts/recommendationFeedback";

/** How the server compares artist names in feedback. */
export const artistKey = normalizeArtist;

/** How the server compares tags in feedback, ignoring the namespace. */
export const tagKey = normalizeTag;

/**
 * The saved feedback once `request` is applied, as the server will save it.
 * Liking needs the gallery itself; without it the liked list is left as is.
 */
export function withFeedback(
  feedback: RecommendationFeedback,
  request: FeedbackRequest,
  gallery?: DoujinSearchResult
): RecommendationFeedback {
  return applyFeedback(
    { ...feedback, mutedTags: feedback.mutedTags ?? [] },
    request.action,
    request,
    gallery
  );
}

/**
 * The picks once a mute is saved: cards by the muted artist or with the muted
 * tag are gone at once; the server's answer fills the gaps.
 */
export function withoutMuted(
  set: RecommendationSet,
  request: FeedbackRequest
): RecommendationSet {
  const hidden = mutedBy(request);
  if (!hidden) return set;
  const items = set.items.filter((item) => !hidden(item));
  return items.length === set.items.length ? set : { ...set, items };
}

function mutedBy(
  request: FeedbackRequest
): ((item: DoujinSearchResult) => boolean) | null {
  if (request.action === "mute-artist" && request.artist) {
    const muted = artistKey(request.artist);
    return (item) => item.artists.some((a) => artistKey(a) === muted);
  }
  if (request.action === "mute-tag" && request.tag) {
    const muted = tagKey(request.tag);
    return (item) => item.tags.some((t) => tagKey(t) === muted);
  }
  return null;
}
