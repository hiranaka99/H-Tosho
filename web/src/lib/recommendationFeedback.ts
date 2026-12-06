import type {
  DoujinSearchResult,
  FeedbackRequest,
  RecommendationFeedback,
  RecommendationSet,
} from "./api";

/** How the server compares artist names in feedback. */
export const artistKey = (name: string) =>
  name
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/\s+/g, " ");

/** How the server compares tags in feedback, ignoring the namespace. */
export const tagKey = (name: string) =>
  name
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/^(?:female|male|tag):/i, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ");

const sameGallery = (
  a: { source: string; galleryId: string },
  b: { source: string; galleryId: string }
) => a.source === b.source && a.galleryId === b.galleryId;

/**
 * The saved feedback once `request` is applied, as the server will save it.
 * Liking needs the gallery itself; without it the liked list is left as is.
 */
export function withFeedback(
  feedback: RecommendationFeedback,
  request: FeedbackRequest,
  gallery?: DoujinSearchResult
): RecommendationFeedback {
  const mutedTags = feedback.mutedTags ?? [];
  const target = { artist: request.artist ?? "", tag: request.tag ?? "" };
  const apply: Record<FeedbackRequest["action"], () => RecommendationFeedback> =
    {
      like: () =>
        gallery
          ? {
              ...feedback,
              liked: [
                ...feedback.liked.filter((g) => !sameGallery(g, request)),
                gallery,
              ],
            }
          : feedback,
      unlike: () => ({
        ...feedback,
        liked: feedback.liked.filter((g) => !sameGallery(g, request)),
      }),
      "mute-artist": () => ({
        ...feedback,
        mutedArtists: [
          ...new Set([
            ...feedback.mutedArtists.map(artistKey),
            artistKey(target.artist),
          ]),
        ],
      }),
      "unmute-artist": () => ({
        ...feedback,
        mutedArtists: feedback.mutedArtists.filter(
          (a) => artistKey(a) !== artistKey(target.artist)
        ),
      }),
      "mute-tag": () => ({
        ...feedback,
        mutedTags: [...new Set([...mutedTags.map(tagKey), tagKey(target.tag)])],
      }),
      "unmute-tag": () => ({
        ...feedback,
        mutedTags: mutedTags.filter((t) => tagKey(t) !== tagKey(target.tag)),
      }),
    };
  return apply[request.action]();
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
