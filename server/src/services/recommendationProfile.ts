import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { getDoujinProvider } from "../downloader/providers.js";
import type { DoujinGallery, DoujinSearchResult } from "../downloader/types.js";
import { type DoujinSource, parseDoujinSource } from "../contracts/doujin.js";
import { galleryReferencesInText } from "../contracts/doujinProviders/index.js";
import {
  createPathTranslator,
  type PathTranslator,
} from "../kavita/libraryPaths.js";
import type { GalleryTagEntry } from "./recommendations.js";
import {
  getExcludedKavitaLibraryPaths,
  type KavitaSeriesSignal,
} from "./recommendationSignals.js";
import {
  getRecommendationFeedback,
  normalizeArtist,
  normalizeTag,
} from "./recommendationFeedback.js";
import { doujinFeaturesOn } from "./settings.js";
import { readField } from "../contracts/guards.js";

const BACKFILL_LIMIT = 25;
/** Unreachable (deleted/404) galleries back off from one hour, doubling to a week. */
const BACKFILL_RETRY_BASE_MS = 60 * 60_000;
const BACKFILL_RETRY_MAX_MS = 7 * 24 * 60 * 60_000;
const backfillFailures = new Map<
  string,
  { failures: number; retryAt: number }
>();

/**
 * Structural/meta Hitomi tags that appear on the majority of galleries and
 * describe format/censorship/translation rather than content taste. Kept out
 * of query generation and diversity overlap penalties so actual preference
 * tags drive discovery.
 */
export const BOILERPLATE_TAGS = new Set([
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
  "webtoon",
  "incomplete",
  "non-h",
  "speechless",
  "text cleaned",
  "oneshot",
  "one-shot",
  "english",
  "japanese",
  "chinese",
  "korean",
  "raw",
  "scanmark",
  "watermarked",
  "variant set",
  "sample",
  "misc",
  "doujinshi",
  "manga",
  "artist cg",
  "game cg",
  "image set",
  "western",
  "colorized",
  "full color",
  "rough translation",
  "mtled",
  "ai generated",
  "original",
  "n/a",
]);

/** Generic manga/anime genres from Kavita (AniList/MAL) that are not Hitomi content tags. */
const GENERIC_KAVITA_GENRES = new Set([
  "action",
  "adventure",
  "comedy",
  "drama",
  "ecchi",
  "fantasy",
  "hentai",
  "horror",
  "mahou shoujo",
  "mecha",
  "music",
  "mystery",
  "psychological",
  "romance",
  "sci-fi",
  "slice of life",
  "sports",
  "supernatural",
  "thriller",
  "seinen",
  "shounen",
  "shoujo",
  "josei",
  "adult",
  "mature",
  "erotica",
  "smut",
  "doujinshi",
  "manga",
  "one-shot",
  "oneshot",
]);

export function isBoilerplateTag(name: string): boolean {
  return BOILERPLATE_TAGS.has(normalizeTag(name));
}

/** `female:`/`male:` area of a tag; null when the source does not state one. */
export type TagGender = "female" | "male" | null;
export type TermKind = "artist" | "group" | "tag" | "series" | "character";

export interface ProfileTerm {
  kind: TermKind;
  name: string;
  /** Tags only: the same word means different things on female and male characters. */
  gender: TagGender;
  /** Weighted frequency across tagged galleries, Kavita signals, watches, and feedback. */
  weight: number;
  /** Search namespace observed per source (null = plain keyword). */
  nsBySource: Partial<Record<DoujinSource, string | null>>;
}

export interface TagPair {
  a: ProfileTerm;
  b: ProfileTerm;
  count: number;
  score: number;
}

export interface TasteProfile {
  terms: ProfileTerm[];
  /** Total weight of the galleries whose tags were counted: a tag's weight over this is its share of the library. */
  tagEvidence: number;
  /** Distinctive co-occurring tag pairs from downloaded and liked galleries. */
  tagPairs: TagPair[];
  /** Score penalties learned from "Not interested" and low ratings, by term key. */
  dislikedTerms: Record<string, number>;
  /** Dominant language of the library, when one covers ≥60% of tagged galleries. */
  language: string | null;
  /** True when the library has ≥5 tagged works split across languages with no ≥60% majority. */
  multiLanguage: boolean;
  /** Median page count of owned galleries, when enough are known. */
  preferredPageCount: number | null;
}

const genderOf = (ns: string | null | undefined): TagGender => {
  const area = ns?.toLowerCase();
  return area === "female" || area === "male" ? area : null;
};

/** The key a term is counted, scored and matched under. */
export function termKey(
  kind: TermKind,
  name: string,
  gender: TagGender = null
): string {
  const value = name.trim().toLowerCase();
  return gender ? `${kind}:${gender}:${value}` : `${kind}:${value}`;
}

export const keyOfTerm = (term: ProfileTerm): string =>
  termKey(term.kind, term.name, term.gender);

/** A tag key without its area: how overlap and boilerplate compare tags. */
export const tagNameOfKey = (key: string): string =>
  key.replace(/^tag:(?:female:|male:)?/, "");

/**
 * The key a gallery's tag is compared under: the profile's when it has one. A
 * tag with an area matches evidence for that area, or evidence that states
 * none; never the other area.
 */
export function tagKeyFor(
  { name, ns }: { name: string; ns?: string | null },
  has: (key: string) => boolean
): string {
  const gender = genderOf(ns);
  const keys = gender
    ? [termKey("tag", name, gender), termKey("tag", name)]
    : [
        termKey("tag", name),
        termKey("tag", name, "female"),
        termKey("tag", name, "male"),
      ];
  return keys.find(has) ?? keys[0];
}

type Terms = Map<string, ProfileTerm>;

function noteNamespace(
  term: ProfileTerm,
  source: DoujinSource,
  ns: string | null
): void {
  const existing = term.nsBySource[source];
  // Prefer a concrete namespace over a keyword slot once seen.
  if (existing === undefined || (existing === null && ns !== null))
    term.nsBySource[source] = ns;
}

function bumpTerm(
  terms: Terms,
  kind: TermKind,
  name: string,
  source: DoujinSource | null,
  ns: string | null,
  weight = 1
): void {
  const clean = name.trim();
  if (!clean || weight <= 0) return;
  const gender = kind === "tag" ? genderOf(ns) : null;
  const key = termKey(kind, clean, gender);
  let term = terms.get(key);
  if (!term) {
    term = { kind, name: clean, gender, weight: 0, nsBySource: {} };
    terms.set(key, term);
  }
  term.weight += weight;
  if (source !== null) noteNamespace(term, source, ns);
}

/**
 * Kavita, nHentai and older feedback name a tag without its area. Join that
 * evidence to the areas other galleries stated, in proportion, so one tag is
 * not split in two. A joined tag keeps the first spelling and position seen.
 */
function joinTagAreas(terms: Terms): Terms {
  const joined: Terms = new Map();
  for (const [key, term] of terms) {
    if (term.kind !== "tag") {
      joined.set(key, term);
      continue;
    }
    const plain = terms.get(termKey("tag", term.name));
    const areas = (["female", "male"] as const).flatMap(
      (gender) => terms.get(termKey("tag", term.name, gender)) ?? []
    );
    if (!plain || !areas.length) {
      joined.set(key, term);
      continue;
    }
    const total = areas.reduce((sum, area) => sum + area.weight, 0);
    for (const area of areas) {
      const areaKey = keyOfTerm(area);
      if (joined.has(areaKey)) continue;
      joined.set(areaKey, {
        ...area,
        name: term.name,
        weight: area.weight + plain.weight * (area.weight / total),
        nsBySource: { ...plain.nsBySource, ...area.nsBySource },
      });
    }
  }
  return joined;
}

function parseEntries(json: string | null | undefined): unknown[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Mild recency decay bucketed by whole days: <=7 days = 1.0, 6 months ≈ 0.69, 2 years ≈ 0.51. */
function recencyWeight(iso?: string | null): number {
  if (!iso) return 1;
  const ageDays = ageInDays(iso);
  if (ageDays <= 7) return 1;
  return Math.round((0.5 + 0.5 * Math.exp(-(ageDays - 7) / 180)) * 1000) / 1000;
}

function ageInDays(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 0;
  return Math.floor(Math.max(0, Date.now() - ms) / 86_400_000);
}

/** A rating of two stars or less says the user did not enjoy the series. */
const isLowRated = (sig: KavitaSeriesSignal): boolean =>
  sig.hasUserRated === true &&
  typeof sig.userRating === "number" &&
  sig.userRating > 0 &&
  sig.userRating <= 2;

/** Engagement multiplier for a Kavita series based on user ratings and reading progress. */
function kavitaEngagementWeight(sig: KavitaSeriesSignal): number {
  if (
    sig.hasUserRated &&
    typeof sig.userRating === "number" &&
    sig.userRating > 0
  ) {
    if (sig.userRating >= 4.5) return 1.6;
    if (sig.userRating >= 3.5) return 1.3;
    return 1.0;
  }
  if (typeof sig.totalReads === "number" && sig.totalReads >= 2) return 1.5;
  if (
    typeof sig.pages === "number" &&
    sig.pages > 0 &&
    typeof sig.pagesRead === "number"
  ) {
    if (sig.pagesRead >= sig.pages * 0.85) return 1.3;
    if (sig.pagesRead > 0) return 1.1;
    return 0.85;
  }
  return 1.0;
}

function normalizePathPrefix(p: string): string {
  const normalized = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:\//i.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized;
}

/** Skip downloads whose output archive lives inside an excluded Kavita library folder. */
function excludedDownloadKeys(): Set<string> {
  const excludedKavitaPaths = getExcludedKavitaLibraryPaths();
  if (!excludedKavitaPaths.length) return new Set();
  let paths: PathTranslator;
  try {
    paths = createPathTranslator();
  } catch {
    paths = createPathTranslator(() => []);
  }
  const roots = excludedKavitaPaths
    .flatMap((p) => {
      const mapped = paths.toHostOrNull(p);
      return mapped && mapped !== p ? [p, mapped] : [p];
    })
    .map(normalizePathPrefix)
    .filter(Boolean);
  if (!roots.length) return new Set();
  const excluded = new Set<string>();
  for (const row of getDb()
    .select({
      source: schema.downloadQueue.source,
      galleryId: schema.downloadQueue.galleryId,
      outputPath: schema.downloadQueue.outputPath,
    })
    .from(schema.downloadQueue)
    .where(isNotNull(schema.downloadQueue.outputPath))
    .all()) {
    if (!row.outputPath) continue;
    const out = normalizePathPrefix(row.outputPath);
    if (roots.some((root) => out === root || out.startsWith(`${root}/`))) {
      excluded.add(`${row.source}:${row.galleryId}`);
    }
  }
  return excluded;
}

/** When each download finished and how many pages it has, for the rows still in the queue history. */
function completedDownloads(): Map<
  string,
  { finishedAt: string | null; pages: number }
> {
  const queue = schema.downloadQueue;
  return new Map(
    getDb()
      .select({
        source: queue.source,
        galleryId: queue.galleryId,
        finishedAt: queue.finishedAt,
        pages: queue.progressTotal,
      })
      .from(queue)
      .where(eq(queue.status, "completed"))
      .all()
      .map(({ source, galleryId, finishedAt, pages }) => [
        `${source}:${galleryId}`,
        { finishedAt, pages },
      ])
  );
}

/** Heuristic: avoid treating raw bracketed single-gallery doujin titles as Hitomi series/parody names. */
function looksLikeSearchableSeriesName(
  name: string,
  downloadedTitles: Set<string>
): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 60) return false;
  if (/[[\]]/.test(trimmed)) return false;
  if (downloadedTitles.has(trimmed.toLowerCase())) return false;
  return true;
}

type PreferenceVote = [
  kind: TermKind,
  name: string,
  source: DoujinSource | null,
  namespace: string | null,
  weight: number,
];

function watchedSearchVotes(): PreferenceVote[] {
  const votes: PreferenceVote[] = [];
  const watches = getDb()
    .select({
      source: schema.watchedSearches.source,
      query: schema.watchedSearches.query,
    })
    .from(schema.watchedSearches)
    .where(isNull(schema.watchedSearches.pausedAt))
    .all();
  for (const watch of watches) {
    // Every watch's terms add weight. Only Hitomi and nHentai queries use the
    // `namespace:value` syntax parsed below, so only they record the namespace
    // per source. This is query syntax, not a watch gate: E-Hentai watches
    // count with no namespace, as before.
    const source =
      watch.source === "hitomi" || watch.source === "nhentai"
        ? (watch.source as DoujinSource)
        : null;
    const tokens = watch.query.trim().split(/\s+/).filter(Boolean);
    for (const raw of tokens) {
      if (raw.startsWith("-") || raw.toLowerCase() === "or") continue;
      const colon = raw.indexOf(":");
      if (colon <= 0) continue;
      const ns = raw.slice(0, colon).toLowerCase();
      const value = raw
        .slice(colon + 1)
        .replace(/_/g, " ")
        .replace(/^["']|["']$/g, "")
        .trim();
      if (!value) continue;
      if (ns === "artist") votes.push(["artist", value, source, "artist", 2]);
      else if (ns === "group") votes.push(["group", value, source, "group", 2]);
      else if (ns === "character")
        votes.push(["character", value, source, "character", 2]);
      else if (ns === "series" || ns === "parody")
        votes.push(["series", value, source, "series", 2]);
      else if (ns === "female" || ns === "male")
        votes.push(["tag", value, source, ns, 1.5]);
      else if (ns === "tag") votes.push(["tag", value, source, null, 1.5]);
    }
  }
  return votes;
}

/**
 * nHentai and E-Hentai list artists, circles, characters, languages and
 * categories among a gallery's tags. Those are counted as their own kinds, or
 * are not taste at all.
 */
const STRUCTURAL_TAG_AREAS = new Set([
  "artist",
  "group",
  "character",
  "parody",
  "series",
  "language",
  "category",
  "cosplayer",
  "reclass",
]);

/** One gallery's vote: everything known about its content, counted once with `weight`. */
interface GalleryVote {
  source: DoujinSource | null;
  weight: number;
  artists: string[];
  groups: string[];
  parodies: string[];
  characters: string[];
  tags: GalleryTagEntry[];
}

/** Trimmed text entries, once each, comparing case-insensitively. */
function distinctText(values: readonly unknown[]): string[] {
  const seen = new Map<string, string>();
  for (const value of values) {
    const text =
      typeof value === "string"
        ? value.trim()
        : typeof value === "number"
          ? String(value)
          : "";
    if (text && !seen.has(text.toLowerCase()))
      seen.set(text.toLowerCase(), text);
  }
  return [...seen.values()];
}

/** Tags stored as plain names or as `{name, ns}`, without the structural ones. */
function tagEntries(values: readonly unknown[]): GalleryTagEntry[] {
  const seen = new Map<string, GalleryTagEntry>();
  for (const value of values) {
    const plain = typeof value === "string" || typeof value === "number";
    const [name] = distinctText([plain ? value : readField(value, "name")]);
    const rawNs = plain ? null : readField(value, "ns");
    const ns = typeof rawNs === "string" ? rawNs : null;
    if (!name || (ns && STRUCTURAL_TAG_AREAS.has(ns.toLowerCase()))) continue;
    const key = termKey("tag", name, genderOf(ns));
    if (!seen.has(key)) seen.set(key, { name, ns });
  }
  return [...seen.values()];
}

/** Parodies that name a franchise; "original" says there is none. */
const franchises = (values: readonly unknown[]): string[] =>
  distinctText(values).filter(
    (name) => !["original", "n/a"].includes(name.toLowerCase())
  );

/** The tag names and areas of a search result, as `tagEntries` reads them. */
const resultTags = (item: DoujinSearchResult) =>
  item.tags.map((name, i) => ({ name, ns: item.tagNamespaces?.[i] ?? null }));

const distinctiveTags = (tags: GalleryTagEntry[]) =>
  tags.filter((tag) => !isBoilerplateTag(tag.name));

function countGallery(terms: Terms, vote: GalleryVote): void {
  const { source, weight } = vote;
  for (const name of vote.artists)
    bumpTerm(terms, "artist", name, source, null, weight);
  for (const name of vote.groups)
    bumpTerm(terms, "group", name, source, "group", weight);
  for (const { name, ns } of vote.tags)
    bumpTerm(terms, "tag", name, source, ns, weight);
  for (const name of vote.parodies)
    bumpTerm(terms, "series", name, source, "series", weight);
  for (const name of vote.characters)
    bumpTerm(terms, "character", name, source, "character", weight);
}

/** Galleries the user said they dislike, or already have. */
function dismissalVotes(countedKeys: Set<string>): {
  disliked: GalleryVote[];
  owned: GalleryVote[];
} {
  const disliked: GalleryVote[] = [];
  const owned: GalleryVote[] = [];
  const dismissed = schema.dismissedGalleries;
  for (const row of getDb()
    .select({
      source: dismissed.source,
      galleryId: dismissed.galleryId,
      artistsJson: dismissed.artistsJson,
      tagsJson: dismissed.tagsJson,
      reason: dismissed.reason,
      dismissedAt: dismissed.dismissedAt,
    })
    .from(dismissed)
    // Dismissals from before the choice existed may mean either, so they say nothing.
    .where(isNotNull(dismissed.reason))
    .all()) {
    const vote = {
      source: parseDoujinSource(row.source),
      artists: distinctText(parseEntries(row.artistsJson)),
      groups: [],
      parodies: [],
      characters: [],
      tags: tagEntries(parseEntries(row.tagsJson)),
    };
    if (row.reason === "owned") {
      // A copy the owned-copy check missed: a mild sign of taste.
      if (!countedKeys.has(`${row.source}:${row.galleryId}`))
        owned.push({ ...vote, weight: 0.5 });
    } else {
      const age = ageInDays(row.dismissedAt);
      disliked.push({
        ...vote,
        weight: 0.5 ** (age / DISLIKE_HALF_LIFE_DAYS),
      });
    }
  }
  return { disliked, owned };
}

/** Parse downloads, watches and feedback once, before Kavita metadata arrives. */
export function buildLocalProfile() {
  const gallery = schema.galleryTags;
  const rows = getDb()
    .select({
      source: gallery.source,
      galleryId: gallery.galleryId,
      title: gallery.title,
      tagsJson: gallery.tagsJson,
      artistsJson: gallery.artistsJson,
      parodiesJson: gallery.parodiesJson,
      charactersJson: gallery.charactersJson,
      groupsJson: gallery.groupsJson,
      language: gallery.language,
      fetchedAt: gallery.fetchedAt,
    })
    .from(gallery)
    .all();
  const excludedDownloads = excludedDownloadKeys();
  const completed = completedDownloads();
  const langCounts = new Map<string, number>();
  let taggedWithLang = 0;

  /** Counted downloads by gallery key, so a low rating can withdraw one. */
  const downloads = new Map<string, GalleryVote>();
  const downloadedTitles = new Set<string>();
  const pageCounts: number[] = [];

  for (const row of rows) {
    const rowKey = `${row.source}:${row.galleryId}`;
    if (excludedDownloads.has(rowKey)) continue;
    if (row.title) downloadedTitles.add(row.title.trim().toLowerCase());
    const download = completed.get(rowKey);
    if (download && download.pages > 0) pageCounts.push(download.pages);
    // Tags of old downloads can be fetched long after the download itself.
    const downloadedAt =
      download?.finishedAt &&
      ageInDays(download.finishedAt) > ageInDays(row.fetchedAt)
        ? download.finishedAt
        : row.fetchedAt;
    downloads.set(rowKey, {
      source: parseDoujinSource(row.source),
      weight: recencyWeight(downloadedAt),
      artists: distinctText(parseEntries(row.artistsJson)),
      groups: distinctText(parseEntries(row.groupsJson)),
      parodies: franchises(parseEntries(row.parodiesJson)),
      characters: distinctText(parseEntries(row.charactersJson)),
      tags: tagEntries(parseEntries(row.tagsJson)),
    });
    const lang = row.language?.trim().toLowerCase();
    if (lang) {
      taggedWithLang += 1;
      langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
    }
  }

  // Keep the parsed votes separate so Kavita still precedes watches and
  // likes for equal-weight terms, display names and namespace precedence.
  const preferences = watchedSearchVotes();

  const feedback = getRecommendationFeedback();
  const mutedArtists = new Set(feedback.mutedArtists.map(normalizeArtist));
  const mutedTags = new Set(feedback.mutedTags.map(normalizeTag));
  /** Tag lists of liked and already-owned picks, which count as galleries of the user's taste. */
  const endorsed: Pick<GalleryVote, "tags" | "weight">[] = [];
  for (const item of feedback.liked) {
    // A positive signal strengthens similar work without marking this gallery owned.
    const tags = tagEntries(resultTags(item));
    endorsed.push({ tags, weight: 2 });
    for (const artist of distinctText(item.artists))
      preferences.push(["artist", artist, item.source, "artist", 3]);
    for (const { name, ns } of tags)
      preferences.push(["tag", name, item.source, ns, 2]);
    for (const parody of franchises(item.parodies ?? []))
      preferences.push(["series", parody, item.source, "series", 2.5]);
    for (const group of distinctText(item.groups ?? []))
      preferences.push(["group", group, item.source, "group", 2.5]);
    for (const character of distinctText(item.characters ?? []))
      preferences.push(["character", character, item.source, "character", 2]);
  }

  const { disliked, owned } = dismissalVotes(new Set(downloads.keys()));
  for (const vote of owned) {
    endorsed.push(vote);
    for (const artist of vote.artists)
      preferences.push(["artist", artist, vote.source, null, vote.weight]);
    for (const { name, ns } of vote.tags)
      preferences.push(["tag", name, vote.source, ns, vote.weight]);
  }

  let language: string | null = null;
  let multiLanguage = false;
  if (taggedWithLang >= 5) {
    let best: [string, number] | null = null;
    for (const [l, n] of langCounts) if (!best || n > best[1]) best = [l, n];
    if (best && best[1] / taggedWithLang >= 0.6) language = best[0];
    else if (langCounts.size >= 2) multiLanguage = true;
  }

  return {
    downloads,
    preferences,
    endorsed,
    disliked,
    downloadedTitles,
    mutedArtists,
    mutedTags,
    pageCounts,
    language,
    multiLanguage,
    feedback,
  };
}

type LocalProfile = ReturnType<typeof buildLocalProfile>;

/** Resolve likely search tags while Kavita loads, without changing their final weights. */
export function localProfileTags(local: LocalProfile): ProfileTerm[] {
  const terms: Terms = new Map();
  for (const vote of local.downloads.values()) countGallery(terms, vote);
  for (const vote of local.preferences) bumpTerm(terms, ...vote);
  return [...joinTagAreas(terms).values()]
    .filter(
      (term) =>
        term.kind === "tag" && !local.mutedTags.has(normalizeTag(term.name))
    )
    .toSorted((a, b) => b.weight - a.weight);
}

const DISLIKE_HALF_LIFE_DAYS = 180;
/** How strongly the usual share of a tag is trusted over a handful of dislikes. */
const DISLIKE_PRIOR = 4;

/**
 * What the disliked galleries have in common that the shown and owned ones do
 * not. A favourite tag is on most picks, so it is on most disliked picks too;
 * only a tag that is on more of them than usual costs a gallery score.
 */
function dislikePenalties(
  disliked: GalleryVote[],
  shown: readonly DoujinSearchResult[],
  terms: Terms,
  tagEvidence: number
): Record<string, number> {
  const penalties: Record<string, number> = {};
  if (!disliked.length) return penalties;
  const has = (key: string) => terms.has(key);
  const keyFor = (tag: GalleryTagEntry) => tagKeyFor(tag, has);

  const shownCounts = new Map<string, number>();
  for (const item of shown)
    for (const key of new Set(tagEntries(resultTags(item)).map(keyFor)))
      shownCounts.set(key, (shownCounts.get(key) ?? 0) + 1);

  let total = 0;
  const tagCounts = new Map<string, number>();
  const artistCounts = new Map<string, number>();
  for (const vote of disliked) {
    total += vote.weight;
    for (const key of new Set(distinctiveTags(vote.tags).map(keyFor)))
      tagCounts.set(key, (tagCounts.get(key) ?? 0) + vote.weight);
    for (const artist of vote.artists) {
      const key = termKey("artist", artist);
      artistCounts.set(key, (artistCounts.get(key) ?? 0) + vote.weight);
    }
  }
  for (const [key, count] of tagCounts) {
    const owned = (terms.get(key)?.weight ?? 0) / Math.max(1, tagEvidence);
    const usual = Math.min(
      0.95,
      Math.max(
        0.01,
        ((shownCounts.get(key) ?? 0) + 10 * owned) / (shown.length + 10)
      )
    );
    const share = (count + DISLIKE_PRIOR * usual) / (total + DISLIKE_PRIOR);
    const lift = Math.log(share / usual);
    if (lift > 0)
      penalties[key] = Math.min(1, 0.5 * lift * (count / (count + 2)));
  }
  // Owned works by the same artist outweigh disliking one of them.
  for (const [key, count] of artistCounts)
    penalties[key] = (2 * count) / (count + 1 + (terms.get(key)?.weight ?? 0));
  return penalties;
}

/** Tags kept per gallery when counting pairs, so a mega-tagged anthology doesn't explode the pair counts. */
const PAIR_TAGS_PER_GALLERY = 12;

/** Distinctive co-occurring tag pairs (PMI-like lift × log frequency) found on two galleries or more. */
function buildTagPairs(
  galleries: Pick<GalleryVote, "tags" | "weight">[],
  terms: Terms
): TagPair[] {
  const has = (key: string) => terms.has(key);
  const tagged = galleries.map(({ tags, weight }) => ({
    weight,
    keys: [
      ...new Set(
        distinctiveTags(tags)
          .map((tag) => tagKeyFor(tag, has))
          .filter(has)
      ),
    ],
  }));
  const tagWeights = new Map<string, number>();
  const tagCounts = new Map<string, number>();
  for (const { keys, weight } of tagged)
    for (const key of keys) {
      tagWeights.set(key, (tagWeights.get(key) ?? 0) + weight);
      tagCounts.set(key, (tagCounts.get(key) ?? 0) + 1);
    }
  const pairs = new Map<
    string,
    { a: string; b: string; count: number; weight: number }
  >();
  for (const { keys, weight } of tagged) {
    // The tags that recur across the library say more than one-off ones.
    const kept = keys
      .filter((key) => (tagCounts.get(key) ?? 0) >= 2)
      .toSorted(
        (a, b) =>
          (tagWeights.get(b) ?? 0) - (tagWeights.get(a) ?? 0) ||
          a.localeCompare(b)
      )
      .slice(0, PAIR_TAGS_PER_GALLERY)
      .toSorted();
    for (const [i, a] of kept.entries())
      for (const b of kept.slice(i + 1)) {
        const key = `${a}|${b}`;
        const pair = pairs.get(key) ?? { a, b, count: 0, weight: 0 };
        pair.count += 1;
        pair.weight += weight;
        pairs.set(key, pair);
      }
  }
  const out: TagPair[] = [];
  for (const { a, b, count, weight } of pairs.values()) {
    const termA = terms.get(a);
    const termB = terms.get(b);
    if (count < 2 || !termA || !termB) continue;
    const usual = Math.sqrt(
      (tagWeights.get(a) ?? 1) * (tagWeights.get(b) ?? 1)
    );
    out.push({
      a: termA,
      b: termB,
      count,
      score: (weight / usual) * Math.log2(1 + weight),
    });
  }
  return out
    .toSorted((x, y) => y.score - x.score || y.count - x.count)
    .slice(0, 16);
}

const linkedKeys = (sig: KavitaSeriesSignal) =>
  galleryReferencesInText(sig.webLinks).map((ref) => ref.key);

/**
 * Finish a roll's local votes with the Kavita ones. `shown` is the serve
 * history that dislikes are compared with.
 */
export function buildProfile(
  signals: KavitaSeriesSignal[],
  local: LocalProfile = buildLocalProfile(),
  shown: readonly DoujinSearchResult[] = []
): TasteProfile {
  const { downloadedTitles, mutedArtists, mutedTags } = local;
  const withdrawn = new Set(signals.filter(isLowRated).flatMap(linkedKeys));
  let counted: Terms = new Map();
  let tagEvidence = 0;
  const galleries: Pick<GalleryVote, "tags" | "weight">[] = [];
  for (const [key, vote] of local.downloads) {
    if (withdrawn.has(key)) continue;
    countGallery(counted, vote);
    galleries.push(vote);
    if (distinctiveTags(vote.tags).length) tagEvidence += vote.weight;
  }

  // Existing-library signals: engagement-weighted vote per series, skipping
  // duplicate full counts when the series links back to an already-counted download.
  const disliked = [...local.disliked];
  const pageCounts = [...local.pageCounts];
  for (const sig of signals) {
    const name = sig.name.trim();
    if (!name) continue;
    const links = linkedKeys(sig);
    const alreadyCounted = links.some((key) => local.downloads.has(key));
    const genres = new Set(distinctText(sig.genres ?? []).map(normalizeTag));
    const vote: GalleryVote = {
      source: null,
      weight: 1,
      artists: distinctText(sig.artists),
      groups: [],
      parodies: [],
      characters: [],
      // Skip generic manga genres (Action, Comedy, Seinen...) that aren't Hitomi content tags.
      tags: tagEntries(sig.tags).filter(
        ({ name: tag }) =>
          !genres.has(normalizeTag(tag)) ||
          !GENERIC_KAVITA_GENRES.has(tag.toLowerCase())
      ),
    };
    if (isLowRated(sig)) {
      disliked.push(vote);
      continue;
    }
    const engagement = kavitaEngagementWeight(sig);
    vote.weight = alreadyCounted ? Math.max(0, engagement - 1) : engagement;
    if (vote.weight <= 0) continue;

    // Only a series that is one gallery says how long a gallery the user likes.
    if (!alreadyCounted && links.length === 1 && sig.pages && sig.pages > 0)
      pageCounts.push(sig.pages);

    if (
      !alreadyCounted &&
      looksLikeSearchableSeriesName(name, downloadedTitles)
    )
      bumpTerm(counted, "series", name, null, null, vote.weight);
    countGallery(counted, vote);
    if (distinctiveTags(vote.tags).length) tagEvidence += vote.weight;
  }

  for (const vote of local.preferences) bumpTerm(counted, ...vote);
  for (const vote of local.endorsed)
    if (distinctiveTags(vote.tags).length) tagEvidence += vote.weight;

  counted = joinTagAreas(counted);
  for (const [key, term] of counted) {
    if (term.kind === "artist" && mutedArtists.has(normalizeArtist(term.name)))
      counted.delete(key);
    if (term.kind === "tag" && mutedTags.has(normalizeTag(term.name)))
      counted.delete(key);
  }

  let preferredPageCount: number | null = null;
  if (pageCounts.length >= 5) {
    pageCounts.sort((a, b) => a - b);
    preferredPageCount = pageCounts[Math.floor(pageCounts.length / 2)];
  }

  return {
    terms: [...counted.values()].toSorted((a, b) => b.weight - a.weight),
    tagEvidence,
    tagPairs: buildTagPairs([...galleries, ...local.endorsed], counted),
    dislikedTerms: dislikePenalties(disliked, shown, counted, tagEvidence),
    language: local.language,
    multiLanguage: local.multiLanguage,
    preferredPageCount,
  };
}

type PersistGalleryTags = (
  source: DoujinSource,
  gallery: DoujinGallery,
  invalidate: boolean,
  downloadedAt?: string | null
) => void;

/** The running backfill; at most one scrapes at a time. */
let tagBackfill: Promise<void> | null = null;

/**
 * Start filling in missing tags in the background unless a backfill is
 * already running. Generation never waits on it: it uses the tags that exist
 * now, and backfilled tags shape later generations. A failure is logged and
 * never reaches the caller.
 */
export function startTagBackfill(persistGalleryTags: PersistGalleryTags): void {
  if (tagBackfill) return;
  const run = backfillMissingTags(persistGalleryTags)
    .catch((error: unknown) => {
      console.warn("[recommendations] tag backfill failed:", error);
    })
    .finally(() => {
      if (tagBackfill === run) tagBackfill = null;
    });
  tagBackfill = run;
}

/** Resolves once the running tag backfill (if any) has finished. */
export async function tagBackfillIdle(): Promise<void> {
  await tagBackfill;
}

/**
 * Fill in tag data for completed downloads that predate the gallery_tags table
 * (or whose capture failed). Capped per run so each pass stays bounded;
 * remaining galleries fill in on later passes.
 */
async function backfillMissingTags(
  persistGalleryTags: PersistGalleryTags
): Promise<void> {
  const db = getDb();
  // Always inspect a bounded missing batch. A global row-count threshold would
  // strand large legacy libraries forever once any ten galleries were tagged.
  // Galleries in backoff are skipped, so the batch over-fetches by their count
  // to keep them from occupying every slot.
  const now = Date.now();
  const backingOff = new Set<string>();
  for (const [key, entry] of backfillFailures)
    if (entry.retryAt > now) backingOff.add(key);
  const completed = db
    .select({
      source: schema.downloadQueue.source,
      galleryId: schema.downloadQueue.galleryId,
      finishedAt: schema.downloadQueue.finishedAt,
    })
    .from(schema.downloadQueue)
    .leftJoin(
      schema.galleryTags,
      and(
        eq(schema.galleryTags.source, schema.downloadQueue.source),
        eq(schema.galleryTags.galleryId, schema.downloadQueue.galleryId)
      )
    )
    .where(
      and(
        eq(schema.downloadQueue.status, "completed"),
        isNull(schema.galleryTags.galleryId)
      )
    )
    .orderBy(desc(schema.downloadQueue.id))
    .limit(BACKFILL_LIMIT + backingOff.size)
    .all();
  const seen = new Set<string>();
  const missing = completed
    .filter((r) => {
      const key = `${r.source}:${r.galleryId}`;
      if (backingOff.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, BACKFILL_LIMIT);
  if (!missing.length) return;

  const bySource = new Map<DoujinSource, typeof missing>();
  for (const row of missing) {
    // Only Hitomi and nHentai downloads are re-fetched. E-Hentai downloads
    // record their tags when they finish and are not re-fetched here, which
    // keeps backfill off E-Hentai's gated request volume. Not a capability gate.
    if (row.source !== "hitomi" && row.source !== "nhentai") continue;
    const source = row.source;
    const rows = bySource.get(source);
    if (rows) rows.push(row);
    else bySource.set(source, [row]);
  }
  for (const [source, rows] of bySource) {
    const provider = getDoujinProvider(source);
    if (!provider) continue;
    for (let i = 0; i < rows.length; i += 8) {
      // The user can turn the doujinshi features off while this runs.
      if (!doujinFeaturesOn()) return;
      await Promise.all(
        rows.slice(i, i + 8).map(async (row) => {
          const key = `${source}:${row.galleryId}`;
          try {
            const gallery = await provider.getGallery(row.galleryId);
            persistGalleryTags(source, gallery, false, row.finishedAt);
            backfillFailures.delete(key);
          } catch {
            // Unreachable galleries stay untagged and back off instead of being
            // re-requested on every refresh.
            const failures = (backfillFailures.get(key)?.failures ?? 0) + 1;
            const delay = Math.min(
              BACKFILL_RETRY_MAX_MS,
              BACKFILL_RETRY_BASE_MS * 2 ** (failures - 1)
            );
            backfillFailures.set(key, {
              failures,
              retryAt: Date.now() + delay,
            });
          }
        })
      );
    }
  }
}
