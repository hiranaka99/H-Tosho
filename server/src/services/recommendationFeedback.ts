import { readStoredValue, writeStoredValue } from "../db/keyValue.js";
import type { DoujinSearchResult } from "../downloader/types.js";
import { isDoujinSource, type DoujinSource } from "../contracts/doujin.js";
import { isRecord, isString, parseJsonRecord } from "../contracts/guards.js";
import {
  applyFeedback,
  normalizeArtist,
  normalizeTag,
  type FeedbackAction,
} from "../contracts/recommendationFeedback.js";

export interface RecommendationFeedback {
  liked: DoujinSearchResult[];
  mutedArtists: string[];
  mutedTags: string[];
}
export const RECOMMENDATION_FEEDBACK_KEY = "recommendation-feedback-v1";

/** Guard for a search result saved as JSON. */
export const isStoredResult = (item: unknown): item is DoujinSearchResult => {
  if (!isRecord(item)) return false;
  const r = item;
  return (
    isDoujinSource(r.source) &&
    typeof r.galleryId === "string" &&
    typeof r.title === "string" &&
    Array.isArray(r.artists) &&
    (r.artists as unknown[]).every((a) => typeof a === "string") &&
    Array.isArray(r.tags) &&
    (r.tags as unknown[]).every((t) => typeof t === "string")
  );
};

const listOf = <T>(value: unknown, guard: (item: unknown) => item is T): T[] =>
  Array.isArray(value) ? (value as unknown[]).filter(guard) : [];

export function getRecommendationFeedback(): RecommendationFeedback {
  const stored =
    parseJsonRecord(readStoredValue(RECOMMENDATION_FEEDBACK_KEY)) ?? {};
  return {
    liked: listOf(stored.liked, isStoredResult),
    mutedArtists: listOf(stored.mutedArtists, isString),
    mutedTags: listOf(stored.mutedTags, isString),
  };
}

export function saveRecommendationFeedback(
  action: FeedbackAction,
  target: {
    source: DoujinSource;
    galleryId: string;
    artist?: string;
    tag?: string;
  },
  item?: DoujinSearchResult
): RecommendationFeedback {
  let feedback = getRecommendationFeedback();
  if (action === "like") {
    if (!item) throw new Error("Gallery metadata is required");
    // One bounded preference vote per gallery, not one vote per click.
    const tags = item.tags.slice(0, 100);
    const tagNamespaces = item.tagNamespaces?.slice(0, tags.length);
    const parodies = item.parodies?.slice(0, 20);
    const groups = item.groups?.slice(0, 20);
    const characters = item.characters?.slice(0, 20);
    feedback = applyFeedback(feedback, action, target, {
      source: item.source,
      galleryId: item.galleryId,
      title: item.title,
      artists: item.artists.slice(0, 30),
      tags,
      ...(tagNamespaces?.some((ns) => ns !== undefined)
        ? { tagNamespaces }
        : {}),
      ...(parodies?.length ? { parodies } : {}),
      ...(groups?.length ? { groups } : {}),
      ...(characters?.length ? { characters } : {}),
      language: item.language,
    });
    if (feedback.liked.length > 500)
      throw new Error(
        "Preference limit reached (500). Remove a preference first."
      );
  } else if (action === "mute-artist") {
    const listed = item?.artists.some(
      (a) => normalizeArtist(a) === normalizeArtist(target.artist ?? "")
    );
    if (!listed) throw new Error("Choose an artist listed for this gallery");
    feedback = applyFeedback(feedback, action, target);
    if (feedback.mutedArtists.length > 500)
      throw new Error(
        "Muted artist limit reached (500). Unmute an artist first."
      );
  } else if (action === "mute-tag") {
    const listed = item?.tags.some(
      (t) => normalizeTag(t) === normalizeTag(target.tag ?? "")
    );
    if (!listed) throw new Error("Choose a tag listed for this gallery");
    feedback = applyFeedback(feedback, action, target);
    if (feedback.mutedTags.length > 500)
      throw new Error("Muted tag limit reached (500). Unmute a tag first.");
  } else feedback = applyFeedback(feedback, action, target);
  writeStoredValue(RECOMMENDATION_FEEDBACK_KEY, JSON.stringify(feedback));
  return feedback;
}
