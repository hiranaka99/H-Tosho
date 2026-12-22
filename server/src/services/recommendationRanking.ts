import type { DoujinGallery, DoujinSearchResult } from "../downloader/types.js";
import type { RecommendationItem } from "./recommendations.js";
import {
  isBoilerplateTag,
  tagKeyFor,
  tagNameOfKey,
  termKey,
} from "./recommendationProfile.js";

export interface Candidate {
  result: DoujinSearchResult;
  score: number;
  reasons: string[];
  matched: Set<string>;
}

export interface RankingOptions {
  /** Score penalties for disliked terms, by term key. */
  dislikedTerms?: Record<string, number>;
  /** Total weight of the galleries behind the tag weights (`TasteProfile.tagEvidence`). */
  tagEvidence?: number;
  /** Real catalog counts for tags (term key -> gallery count) from Hitomi tagindex. */
  globalTagCounts?: ReadonlyMap<string, number>;
  /** Median page count of the user's library for subtle length affinity. */
  preferredPageCount?: number | null;
}

const normalized = (value: string): string => value.trim().toLowerCase();
const galleryKey = (result: DoujinSearchResult): string =>
  `${result.source}:${result.galleryId}`;
const artistKeys = (result: DoujinSearchResult): string[] => [
  ...new Set(result.artists.map(normalized).filter(Boolean)),
];

/** Rough catalog size, used until enough counts are known to calibrate against. */
const CATALOG_SIZE = 1_000_000;
/** Counts needed to calibrate, and the share of them (the most common tags) it uses. */
const CALIBRATION_TAGS = 8;
const CALIBRATION_SHARE = 0.25;
/** Galleries' worth of trust in a tag's usual share before the library's own share counts. */
const TAG_PRIOR = 2;

/**
 * Each counted tag's usual share of galleries. Counts cover the whole catalog,
 * whose size and tagging habits are unknown, so they are scaled until the most
 * common tags are as common in total as they are in the library. Only the
 * differences between tags are left to say what the user prefers. Rarer tags
 * are left out of the scale: only those the user happens to own are counted at
 * all, which would make every tag look more usual than it is.
 */
export function usualTagShares(
  termWeights: ReadonlyMap<string, number>,
  tagEvidence: number,
  counts: ReadonlyMap<string, number> | undefined
): Map<string, number> {
  const shares = new Map<string, number>();
  if (!counts) return shares;
  let owned = 0;
  let catalog = 0;
  const common = [...counts]
    .toSorted((a, b) => b[1] - a[1])
    .slice(
      0,
      Math.max(CALIBRATION_TAGS, Math.ceil(counts.size * CALIBRATION_SHARE))
    );
  for (const [key, count] of common) {
    owned += termWeights.get(key) ?? 0;
    catalog += count;
  }
  const scale =
    common.length >= CALIBRATION_TAGS && owned > 0 && tagEvidence > 0
      ? owned / tagEvidence / catalog
      : 1 / CATALOG_SIZE;
  for (const [key, count] of counts)
    shares.set(key, Math.min(0.9, count * scale));
  return shares;
}

/**
 * How much more often a tag is in the library than usual, on a log scale:
 * positive for a preference, negative for a tag the user has little of. The
 * less evidence there is either way, the closer it is to zero.
 */
export function tagAffinity(
  weight: number,
  tagEvidence: number,
  usualShare: number
): number {
  const share = (weight + TAG_PRIOR * usualShare) / (tagEvidence + TAG_PRIOR);
  const lift = Math.min(3, Math.max(-1.5, Math.log(share / usualShare)));
  const evidence = Math.max(weight, tagEvidence * usualShare);
  return lift * (evidence / (evidence + 3));
}

/** A tag the user has none of is weak evidence: it may just be new to them. */
const UNKNOWN_TAG_WEIGHT = 0.3;

/** Damped so a hundredfold count matters, but does not dominate linearly. */
const damped = (weight: number) => 1 + Math.log2(1 + Math.max(0, weight));

/** Recompute rather than accumulate: a gallery found by several queries gets one language bonus. */
export function rankCandidates(
  candidates: Candidate[],
  termWeights: ReadonlyMap<string, number>,
  preferredLanguage: string | null,
  options: RankingOptions = {}
): void {
  const has = (key: string) => termWeights.has(key);
  /** Every tag of each candidate, under its profile key when it has one. */
  const tagKeys = candidates.map(({ result, matched }) => {
    const keys = new Set([...matched].filter((key) => key.startsWith("tag:")));
    for (const [i, name] of result.tags.entries())
      keys.add(tagKeyFor({ name, ns: result.tagNamespaces?.[i] }, has));
    return keys;
  });
  const tagFrequency = new Map<string, number>();
  for (const keys of tagKeys)
    for (const key of keys)
      tagFrequency.set(key, (tagFrequency.get(key) ?? 0) + 1);

  const tagEvidence =
    options.tagEvidence ??
    Math.max(
      0,
      ...[...termWeights].map(([key, w]) => (key.startsWith("tag:") ? w : 0))
    );
  const catalogShares = usualTagShares(
    termWeights,
    tagEvidence,
    options.globalTagCounts
  );
  const affinities = new Map<string, number>();
  for (const [key, frequency] of tagFrequency) {
    // Without a catalog count, the candidates themselves say how common a tag is.
    const usual =
      catalogShares.get(key) ?? (frequency + 1) / (candidates.length + 2);
    const weight = termWeights.get(key);
    const affinity =
      weight === undefined
        ? UNKNOWN_TAG_WEIGHT * tagAffinity(0, tagEvidence, usual)
        : tagAffinity(weight, tagEvidence, usual);
    affinities.set(
      key,
      isBoilerplateTag(tagNameOfKey(key)) ? affinity * 0.25 : affinity
    );
  }

  // Only add a language bonus when candidates actually vary in language; adding a
  // constant to every candidate says nothing about any of them.
  const hitomiCandidates = candidates.filter(
    (c) => c.result.source === "hitomi"
  );
  const hasMixedLanguages =
    Boolean(preferredLanguage) &&
    hitomiCandidates.some(
      (c) => normalized(c.result.language ?? "") === preferredLanguage
    ) &&
    hitomiCandidates.some(
      (c) => normalized(c.result.language ?? "") !== preferredLanguage
    );

  const nowMs = Date.now();
  const disliked = options.dislikedTerms ?? {};
  const preferredPages = options.preferredPageCount ?? null;

  for (const [index, candidate] of candidates.entries()) {
    const strongest = (kind: string) =>
      Math.max(
        0,
        ...[...candidate.matched].flatMap((term) => {
          const weight = termWeights.get(term);
          return weight !== undefined && term.startsWith(`${kind}:`)
            ? [damped(weight)]
            : [];
        })
      );
    const best = {
      artist: strongest("artist"),
      group: strongest("group"),
      series: strongest("series"),
      character: strongest("character"),
    };
    // A circle is usually its artist, and a character its series: the weaker
    // of each pair confirms the stronger one rather than counting again.
    const creatorScore = Math.max(best.artist, 0.8 * best.group);
    const franchiseScore =
      Math.max(0.7 * best.series, 0.6 * best.character) +
      (best.series && best.character ? 0.5 : 0);

    let tagScore = 0;
    for (const key of tagKeys[index]) tagScore += affinities.get(key) ?? 0;

    let score = creatorScore + franchiseScore + tagScore;

    // Multi-axis synergy: a known creator or franchise with the right content is a stronger signal.
    if (creatorScore + franchiseScore > 0 && tagScore > 0.5) score += 0.75;

    if (
      hasMixedLanguages &&
      preferredLanguage &&
      candidate.result.source === "hitomi" &&
      normalized(candidate.result.language ?? "") === preferredLanguage
    ) {
      score += 1.5;
    }

    // Gentle recency and length alignment nudges.
    if (candidate.result.uploadedAt) {
      const age = nowMs - Date.parse(candidate.result.uploadedAt);
      if (age >= 0 && age <= 90 * 86_400_000) score += 0.25;
    }
    if (preferredPages && preferredPages > 0 && candidate.result.pageCount) {
      const ratio = Math.abs(
        Math.log2(candidate.result.pageCount / preferredPages)
      );
      if (ratio < 0.75) score += 0.25 * (1 - ratio / 0.75);
    }

    let penalty = 0;
    for (const artist of artistKeys(candidate.result))
      penalty += disliked[termKey("artist", artist)] ?? 0;
    for (const key of tagKeys[index]) penalty += disliked[key] ?? 0;

    candidate.score = score - Math.min(3, penalty);
    // The strongest reasons lead: cards show only the first ones.
    const strength = (reason: string) => {
      const separator = reason.indexOf(" ");
      const kind = reason.slice(0, separator);
      if (kind !== "tag") return 10;
      const name = reason.slice(separator + 1);
      return Math.max(
        -10,
        ...[...tagKeys[index]]
          .filter((key) => tagNameOfKey(key) === normalized(name))
          .map((key) => affinities.get(key) ?? 0)
      );
    };
    const strengths = new Map(
      candidate.reasons.map((reason) => [reason, strength(reason)])
    );
    candidate.reasons = candidate.reasons.toSorted(
      (a, b) => (strengths.get(b) ?? 0) - (strengths.get(a) ?? 0)
    );
  }
}

// Explicit, trailing language labels only. Never strip arbitrary bracketed
// text, punctuation, chapter/volume numbers, or fuzzy-match similar titles.
const LANGUAGE_SUFFIX =
  /\s*(?:\[(?:english|japanese|chinese|korean|spanish|french|german|italian|portuguese|russian|thai|vietnamese|indonesian|polish|turkish|dutch|hungarian|ukrainian|czech|arabic)\]|\((?:english|japanese|chinese|korean|spanish|french|german|italian|portuguese|russian|thai|vietnamese|indonesian|polish|turkish|dutch|hungarian|ukrainian|czech|arabic)\))\s*$/i;
// Known edition qualifiers that commonly follow a language label on Hitomi.
const EDITION_QUALIFIER =
  /\s*(?:\[(?:decensored|uncensored|rewrite|dl\s*edition|colorized)\]|\((?:decensored|uncensored|rewrite|dl\s*edition|colorized)\))\s*$/i;

/**
 * Search results expose gallery IDs, not a provider's stable cross-edition work
 * ID. The conservative fallback merges only explicitly language-suffixed
 * titles (optionally followed by a known edition qualifier such as [Decensored])
 * with identical remaining text, identical nonempty artist sets, and
 * identical positive page counts. Unsuffixed titles or incomplete metadata
 * retain gallery identity; a generic title alone never establishes a work.
 */
export function workKey(result: DoujinSearchResult): string {
  const artists = artistKeys(result).toSorted();
  if (
    !artists.length ||
    !result.pageCount ||
    result.pageCount <= 0 ||
    !Number.isFinite(result.pageCount)
  )
    return galleryKey(result);
  let stripped = result.title;
  while (EDITION_QUALIFIER.test(stripped))
    stripped = stripped.replace(EDITION_QUALIFIER, "");
  if (!LANGUAGE_SUFFIX.test(stripped)) return galleryKey(result);
  const title = stripped.replace(LANGUAGE_SUFFIX, "").trim();
  if (!title) return galleryKey(result);
  return `edition:${JSON.stringify([title, artists, result.pageCount])}`;
}

function overlapTerms(
  result: DoujinSearchResult,
  reasons: string[],
  matched?: Set<string>
): Set<string> {
  const terms = new Set<string>();
  for (const tag of result.tags) {
    if (!isBoilerplateTag(tag)) terms.add(`tag:${normalized(tag)}`);
  }
  for (const term of matched ?? []) {
    if (term.startsWith("series:")) terms.add(term);
    else if (term.startsWith("tag:") && !isBoilerplateTag(tagNameOfKey(term)))
      terms.add(`tag:${tagNameOfKey(term)}`);
  }
  for (const reason of reasons) {
    if (reason.startsWith("tag ") || reason.startsWith("series ")) {
      const separator = reason.indexOf(" ");
      const kind = reason.slice(0, separator);
      const val = normalized(reason.slice(separator + 1));
      if (kind === "series" || !isBoilerplateTag(val))
        terms.add(`${kind}:${val}`);
    }
  }
  const gallery = result as Partial<DoujinGallery>;
  if (gallery.series) terms.add(`series:${normalized(gallery.series)}`);
  for (const series of gallery.parodies ?? [])
    terms.add(`series:${normalized(series)}`);
  return terms;
}

function selectionKeys(result: DoujinSearchResult) {
  return {
    artists: artistKeys(result),
    gallery: galleryKey(result),
    work: workKey(result),
  };
}

/** The same hard diversity rules apply to weighted draws and ordered history. */
export function selectionExclusions(selected: RecommendationItem[]) {
  const artists = new Set<string>();
  const galleries = new Set<string>();
  const works = new Set<string>();
  const add = (keys: ReturnType<typeof selectionKeys>) => {
    for (const artist of keys.artists) artists.add(artist);
    galleries.add(keys.gallery);
    works.add(keys.work);
  };
  const allows = (keys: ReturnType<typeof selectionKeys>) =>
    !galleries.has(keys.gallery) &&
    !works.has(keys.work) &&
    !keys.artists.some((artist) => artists.has(artist));
  for (const item of selected) add(selectionKeys(item));
  return {
    add,
    allows,
    take(item: RecommendationItem) {
      const keys = selectionKeys(item);
      if (!allows(keys)) return false;
      add(keys);
      return true;
    },
  };
}

/** Share of the pool's score spread that makes a pick e times likelier. Lower is stricter. */
const DRAW_TEMPERATURE = 0.25;
/** Score spread a candidate loses when the earlier picks all share all of its terms. */
const OVERLAP_COST = 0.5;

function spread(values: number[]): number {
  if (!values.length) return 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length
  );
}

/**
 * Seeded weighted sampling without replacement, where the weight grows
 * exponentially with the score, so good matches clearly lead and the rest
 * still rotate. Actual artist identities and work identities are hard
 * exclusions across passes; tag/series repetition only lowers the score for
 * the draw, so shared tastes cannot prevent filling the set.
 * Returns new picks only; callers carry earlier picks in alreadySelected.
 */
export function selectRecommendations(
  candidates: Candidate[],
  count: number,
  rng: () => number,
  alreadySelected: RecommendationItem[] = []
): RecommendationItem[] {
  const exclusions = selectionExclusions(alreadySelected);
  const termCounts = new Map<string, number>();
  let counted = 0;
  const countTerms = (terms: Set<string>): void => {
    counted += 1;
    for (const term of terms)
      termCounts.set(term, (termCounts.get(term) ?? 0) + 1);
  };
  for (const item of alreadySelected)
    countTerms(overlapTerms(item, item.reasons));
  const pool = candidates.map((candidate) => ({
    candidate,
    keys: selectionKeys(candidate.result),
    terms: overlapTerms(candidate.result, candidate.reasons, candidate.matched),
  }));
  // Equal scores still need a scale for overlap to matter.
  const scale = Math.max(0.5, spread(candidates.map(({ score }) => score)));
  const out: RecommendationItem[] = [];
  while (out.length < count) {
    const eligible = pool.filter((entry) => exclusions.allows(entry.keys));
    if (!eligible.length) break;
    const scores = eligible.map(({ candidate, terms }) => {
      let shared = 0;
      for (const term of terms) shared += termCounts.get(term) ?? 0;
      const overlap = shared ? shared / (terms.size * counted) : 0;
      return candidate.score / scale - OVERLAP_COST * overlap;
    });
    const top = scores.reduce((max, score) => Math.max(max, score), -Infinity);
    const weights = scores.map((score) =>
      Math.exp((score - top) / DRAW_TEMPERATURE)
    );
    let draw = rng() * weights.reduce((sum, weight) => sum + weight, 0);
    let chosenIndex = eligible.length - 1;
    for (const [i, weight] of weights.entries()) {
      draw -= weight;
      if (draw < 0) {
        chosenIndex = i;
        break;
      }
    }
    const chosen = eligible[chosenIndex];
    exclusions.add(chosen.keys);
    countTerms(chosen.terms);
    out.push({
      ...chosen.candidate.result,
      reasons: [...chosen.candidate.reasons],
    });
  }
  return out;
}

const isAnchor = (candidate: Candidate) =>
  [...candidate.matched].some((term) => !term.startsWith("tag:"));

/**
 * Balanced slot selection: up to a third of the slots go to galleries by a
 * known creator or from a known franchise, one in six explores the better half
 * of the pool with even odds, and the rest come from the whole ranked pool.
 * Artist/work uniqueness and tag diversity hold across all of them.
 */
export function selectBalancedRecommendations(
  candidates: Candidate[],
  count: number,
  rng: () => number,
  alreadySelected: RecommendationItem[] = []
): RecommendationItem[] {
  if (count <= 0 || !candidates.length) return [];
  const picks: RecommendationItem[] = [];
  const take = (from: Candidate[], slots: number) => {
    picks.push(
      ...selectRecommendations(
        from,
        Math.min(slots, count - picks.length),
        rng,
        [...alreadySelected, ...picks]
      )
    );
  };
  const anchors = candidates.filter(isAnchor);
  if (anchors.length < candidates.length)
    take(anchors, Math.max(1, Math.floor(count / 3)));
  const exploring = Math.floor(count / 6);
  take(candidates, count - picks.length - exploring);
  const better = candidates
    .toSorted((a, b) => b.score - a.score)
    .slice(0, Math.ceil(candidates.length / 2));
  take(
    better.map((candidate) => ({ ...candidate, score: 0 })),
    exploring
  );
  take(candidates, count - picks.length);
  // Interleave the kinds of picks gently instead of clumping all artist picks in row 1.
  for (let i = picks.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [picks[i], picks[j]] = [picks[j], picks[i]];
  }
  return picks;
}
