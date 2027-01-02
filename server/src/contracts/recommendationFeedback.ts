/**
 * How recommendation feedback (likes, muted artists, muted tags) compares
 * names and changes with each action. The server saves feedback with these
 * rules and the web shows a change before the server confirms it, so both
 * read them here. Pure module: no I/O.
 */

/**
 * Structural/meta tags hidden from the recommendation feedback tag-mute list
 * (and excluded from recommendation profiling) because they describe format,
 * language, or censorship rather than content taste.
 */
export const BOILERPLATE_UI_TAGS: ReadonlySet<string> = new Set([
  "sole female",
  "sole male",
  "mosaic censorship",
  "full censorship",
  "uncensored",
  "decensored",
  "censored",
  "translated",
  "rewrite",
  "digital",
  "multi-work series",
  "story arc",
  "anthology",
  "tankoubon",
  "incomplete",
  "english",
  "japanese",
  "chinese",
  "korean",
  "raw",
  "text cleaned",
  "oneshot",
  "one-shot",
  "original",
]);

/** `normalizeArtist` for a name that is already in NFKC form. */
export const foldArtist = (name: string) =>
  name.trim().toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ");

/** How feedback compares artist names. */
export const normalizeArtist = (name: string) =>
  foldArtist(name.normalize("NFKC"));

/** How feedback compares tags, ignoring the namespace. */
export const normalizeTag = (name: string) =>
  name
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/^(?:female|male|tag):/i, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ");

/** The parts of a pick's saved reason, such as "tag glasses" or "artist some name". */
export function splitReason(reason: string): { kind: string; value: string } {
  const [kind] = reason.split(" ", 1);
  return { kind, value: reason.slice(kind.length + 1).trim() };
}

export const FEEDBACK_ACTIONS = [
  "like",
  "unlike",
  "mute-artist",
  "unmute-artist",
  "mute-tag",
  "unmute-tag",
] as const;
export type FeedbackAction = (typeof FEEDBACK_ACTIONS)[number];

/** Why a pick is hidden. Only `disliked` counts against similar galleries. */
export const DISMISS_REASONS = ["owned", "disliked"] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];

interface GalleryRef {
  source: string;
  galleryId: string;
}

/** Saved feedback, whatever shape the liked galleries are kept in. */
interface FeedbackLists<Liked extends GalleryRef> {
  liked: Liked[];
  mutedArtists: string[];
  mutedTags: string[];
}

const sameGallery = (a: GalleryRef, b: GalleryRef) =>
  a.source === b.source && a.galleryId === b.galleryId;

/**
 * The feedback once `action` is applied to `target`. Liking needs the gallery
 * as it will be kept; without it the liked list is left as is. Checks (that a
 * muted name is listed on the gallery, list limits) are the caller's.
 */
export function applyFeedback<Liked extends GalleryRef>(
  feedback: FeedbackLists<Liked>,
  action: FeedbackAction,
  target: GalleryRef & { artist?: string; tag?: string },
  liked?: Liked
): FeedbackLists<Liked> {
  const artist = normalizeArtist(target.artist ?? "");
  const tag = normalizeTag(target.tag ?? "");
  const others = feedback.liked.filter((g) => !sameGallery(g, target));
  const apply: Record<FeedbackAction, () => FeedbackLists<Liked>> = {
    like: () => (liked ? { ...feedback, liked: [...others, liked] } : feedback),
    unlike: () => ({ ...feedback, liked: others }),
    "mute-artist": () => ({
      ...feedback,
      mutedArtists: [
        ...new Set([...feedback.mutedArtists.map(normalizeArtist), artist]),
      ],
    }),
    "unmute-artist": () => ({
      ...feedback,
      mutedArtists: feedback.mutedArtists.filter(
        (a) => normalizeArtist(a) !== artist
      ),
    }),
    "mute-tag": () => ({
      ...feedback,
      mutedTags: [...new Set([...feedback.mutedTags.map(normalizeTag), tag])],
    }),
    "unmute-tag": () => ({
      ...feedback,
      mutedTags: feedback.mutedTags.filter((t) => normalizeTag(t) !== tag),
    }),
  };
  return apply[action]();
}
