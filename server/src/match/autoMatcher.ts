import { getProvider } from "../providers/registry.js";
import type {
  MetadataFetchOptions,
  MetadataProvider,
  SearchResult,
  SeriesMetadata,
  MediaType,
} from "../providers/types.js";
import {
  AUTO_MATCH_THRESHOLD,
  CERTAIN_TITLE_SCORE,
  canonicalTitle,
  compareTitles,
  titleSearchParts,
  type TitleComparison,
} from "./normalize.js";
import type { KavitaSeries } from "../kavita/types.js";
import { hasFields, parseJson, readField } from "../contracts/guards.js";

export interface CandidateMatch {
  providerId: string;
  providerSeriesId: string;
  title: string;
  type: string;
  year?: number;
  coverUrl?: string;
  summary?: string;
  score: number;
}

function parseCandidateMatch(value: unknown): CandidateMatch | null {
  if (
    !hasFields(value, {
      providerId: "string",
      providerSeriesId: "string",
      title: "string",
    })
  )
    return null;
  const type = readField(value, "type");
  const score = readField(value, "score");
  const year = readField(value, "year");
  const coverUrl = readField(value, "coverUrl");
  const summary = readField(value, "summary");
  return {
    providerId: value.providerId,
    providerSeriesId: value.providerSeriesId,
    title: value.title,
    type: typeof type === "string" ? type : "",
    score: typeof score === "number" ? score : 0,
    ...(typeof year === "number" ? { year } : {}),
    ...(typeof coverUrl === "string" ? { coverUrl } : {}),
    ...(typeof summary === "string" ? { summary } : {}),
  };
}

/** Stored match candidates, without any entry that lacks a provider identity and title. */
export function parseCandidateMatches(json: string): CandidateMatch[] {
  const value = parseJson(json);
  if (!Array.isArray(value)) return [];
  return (value as unknown[])
    .map(parseCandidateMatch)
    .filter((candidate): candidate is CandidateMatch => candidate !== null);
}

export interface MatchOutcome {
  /** The best candidate is worth suggesting. */
  matched: boolean;
  /**
   * The best candidate may be applied without a person choosing it: its title
   * is exact or near-exact, no part number speaks against it, and no other
   * candidate fits as well.
   */
  certain: boolean;
  best: CandidateMatch | null;
  /** How the best candidate's title compares with the series name. */
  bestTitles: TitleComparison | null;
  /** Other candidates whose titles fit exactly as well as the best one's. */
  equallyGood: CandidateMatch[];
  candidates: CandidateMatch[];
  searchedProviders: string[];
  /** Enabled providers skipped for this search (providerId -> reason), e.g. no light novels. */
  skippedProviders: Record<string, string>;
  errors: Record<string, string>;
}

export interface AutoMatchOptions {
  /** Ordered provider ids to evaluate. Missing/empty = use stored priorities. */
  providerOrder?: string[];
  /** Media type hint (MANGA | NOVEL | COMIC | WEBTOON). */
  type?: MediaType;
  /** Search query override (defaults to series name). */
  query?: string;
  /** Threshold override. */
  threshold?: number;
  /** Search every provider even after a certain match (Identify, match suggestions). Automatic matching stops there for speed. */
  searchAll?: boolean;
  /** Credentials map: providerId -> Record<string,string>. */
  credentials: Record<string, Record<string, string>>;
  enabledProviders: string[];
  signal?: AbortSignal;
}

/** A candidate with the comparison its score comes from. */
interface ScoredCandidate {
  match: CandidateMatch;
  titles: TitleComparison;
}

/** Best first. Equal scores are compared by the titles as written. */
function byTitle(a: TitleComparison, b: TitleComparison): number {
  return b.score - a.score || b.originalScore - a.originalScore;
}

/** In a manga library a novel loses a title tie, but two manga still tie. */
function byTitleAndType(
  a: ScoredCandidate,
  b: ScoredCandidate,
  preferredType?: MediaType
): number {
  return (
    byTitle(a.titles, b.titles) ||
    (preferredType === "MANGA"
      ? Number(a.match.type === "NOVEL") - Number(b.match.type === "NOVEL")
      : 0)
  );
}

/**
 * Compare a search result with the series name across every known title
 * variant (display title + provider alternates). Returns the best comparison
 * and the variant that achieved it, so candidates display the name the folder
 * actually matches. Ties keep the display title.
 */
function bestVariant(
  seriesName: string,
  r: SearchResult
): { titles: TitleComparison; title: string } {
  let title = r.title;
  let titles = compareTitles(seriesName, title);
  for (const alt of r.altTitles ?? []) {
    const other = compareTitles(seriesName, alt);
    if (byTitle(other, titles) < 0) {
      titles = other;
      title = alt;
    }
  }
  return { titles, title };
}

/**
 * The same entry can surface from multiple live searches (full name plus
 * fallback part queries). Collapse duplicates by provider + series id, keeping
 * the better title.
 */
function withoutDuplicates(
  candidates: readonly ScoredCandidate[]
): ScoredCandidate[] {
  const deduped = new Map<string, ScoredCandidate>();
  for (const c of candidates) {
    const key = `${c.match.providerId}:${c.match.providerSeriesId}`;
    const prev = deduped.get(key);
    if (!prev || byTitle(c.titles, prev.titles) < 0) deduped.set(key, c);
  }
  return [...deduped.values()];
}

/** The candidate we may apply without a person choosing it, if any. */
function certainMatch(
  candidates: readonly ScoredCandidate[],
  preferredType?: MediaType
): CandidateMatch | undefined {
  const [top, second] = withoutDuplicates(candidates).toSorted((a, b) =>
    byTitleAndType(a, b, preferredType)
  );
  return top !== undefined &&
    top.titles.score >= CERTAIN_TITLE_SCORE &&
    (top.titles.partNumbers === "same" || top.titles.partNumbers === "none") &&
    (second === undefined || byTitleAndType(second, top, preferredType) !== 0)
    ? top.match
    : undefined;
}

/**
 * Auto-matcher: evaluates providers in priority order and returns the best
 * candidate above threshold. Stops early on a certain match.
 * When the full series name scores nothing usable, retries each
 * separator-delimited part of the name (see titleSearchParts) so compound
 * Kavita names like "Aizome - Fill With LOVE" still find their bare title.
 */
export async function autoMatch(
  series: Pick<KavitaSeries, "name" | "id">,
  options: AutoMatchOptions
): Promise<MatchOutcome> {
  const threshold = options.threshold ?? AUTO_MATCH_THRESHOLD;
  const skippedProviders: Record<string, string> = {};
  const providers: MetadataProvider[] = [];
  for (const id of options.providerOrder ?? []) {
    if (!options.enabledProviders.includes(id)) continue;
    const provider = getProvider(id);
    if (!provider) continue;
    if (options.type && !provider.supportedTypes.includes(options.type)) {
      skippedProviders[id] =
        options.type === "NOVEL"
          ? "does not list light novels"
          : "does not list this type of series";
    } else providers.push(provider);
  }
  const query = options.query ?? series.name;
  const candidates: ScoredCandidate[] = [];
  const searchedProviders: string[] = [];
  const errors: Record<string, string> = {};

  const searchOneProvider = async (
    provider: MetadataProvider,
    searchQuery: string
  ): Promise<ScoredCandidate[]> => {
    options.signal?.throwIfAborted();
    const providerId = provider.id;
    try {
      provider.setCredentials(options.credentials[providerId] ?? {});
      const results = await provider.search(
        searchQuery,
        options.type,
        options.signal
      );
      if (!searchedProviders.includes(providerId))
        searchedProviders.push(providerId);
      const out: ScoredCandidate[] = [];
      for (const r of results) {
        if (!r.title) continue;
        if (options.type === "NOVEL" && r.type !== "NOVEL") continue;
        // Score against every known title variant: folder names often match
        // a romanized or alternate title the display title misses. The best
        // scoring variant becomes the candidate's displayed title.
        const { titles, title } = bestVariant(series.name, r);
        out.push({
          match: {
            providerId: provider.id,
            providerSeriesId: r.providerSeriesId,
            title,
            type: r.type,
            year: r.year,
            coverUrl: r.coverUrl,
            summary: r.summary,
            score: titles.score,
          },
          titles,
        });
      }
      return out;
    } catch (err) {
      options.signal?.throwIfAborted();
      errors[providerId] = err instanceof Error ? err.message : String(err);
      return [];
    }
  };

  const searchProviders = async (searchQuery: string): Promise<void> => {
    if (options.searchAll) {
      const perProvider = await Promise.all(
        providers.map((provider) => searchOneProvider(provider, searchQuery))
      );
      options.signal?.throwIfAborted();
      for (const list of perProvider) candidates.push(...list);
      return;
    }
    for (const provider of providers) {
      candidates.push(...(await searchOneProvider(provider, searchQuery)));
      // A later provider can still win a tie against this novel.
      const certain = certainMatch(candidates, options.type);
      if (certain && !(options.type === "MANGA" && certain.type === "NOVEL"))
        break;
    }
  };

  await searchProviders(query);

  // No confident match with the full series name? Kavita names often concatenate
  // title + subtitle ("Aizome - Fill With LOVE") and provider title search can't
  // see through the compound string — retry each separator-delimited part so bare
  // titles still surface. Stop once a high-confidence match hits (or threshold
  // is met during background matching) so later parts do not stall on slow
  // providers.
  const bestScore = () =>
    candidates.reduce((m, c) => Math.max(m, c.titles.score), 0);
  if (bestScore() < threshold) {
    const exitBar = options.searchAll ? CERTAIN_TITLE_SCORE : threshold;
    for (const part of titleSearchParts(query)) {
      if (part === query) continue;
      await searchProviders(part);
      if (bestScore() >= exitBar) break;
    }
  }
  const merged = withoutDuplicates(candidates);
  // Titles that still tie as written are broken by token overlap with the
  // query, so a title sharing more of it wins regardless of provider priority
  // or catalog merge order.
  const queryTokens = new Set(canonicalTitle(query).split(" "));
  const sharedTokenCount = new Map<string, number>();
  const sharedTokens = (c: CandidateMatch): number => {
    let n = sharedTokenCount.get(c.title);
    if (n === undefined) {
      const tokens = new Set(canonicalTitle(c.title).split(" "));
      n = 0;
      for (const w of queryTokens) if (tokens.has(w)) n++;
      sharedTokenCount.set(c.title, n);
    }
    return n;
  };
  merged.sort(
    (a, b) =>
      byTitleAndType(a, b, options.type) ||
      sharedTokens(b.match) - sharedTokens(a.match)
  );
  const top = merged[0];
  return {
    matched: !!top && top.titles.score >= threshold,
    certain: !!certainMatch(merged, options.type),
    best: top?.match ?? null,
    bestTitles: top?.titles ?? null,
    equallyGood: merged
      .slice(1)
      .filter((c) => byTitleAndType(c, top, options.type) === 0)
      .map((c) => c.match),
    candidates: merged.slice(0, 10).map((c) => c.match),
    searchedProviders,
    skippedProviders,
    errors,
  };
}

/**
 * Fetch full metadata from a single provider for a confirmed match. Matching
 * and sync are 1:1 with providers, so no cross-provider blending happens.
 */
export async function fetchProviderMetadata(
  providerId: string,
  providerSeriesId: string,
  credentials: Record<string, Record<string, string>>,
  signal?: AbortSignal,
  opts?: MetadataFetchOptions
): Promise<SeriesMetadata> {
  const provider = getProvider(providerId);
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);
  provider.setCredentials(credentials[providerId] ?? {});
  return provider.getSeriesMetadata(providerSeriesId, signal, opts);
}

/**
 * Use the provider's batch metadata fetcher unless single-item `getSeriesMetadata`
 * was monkey-patched directly on the instance (e.g. test mocks) without its batch peer.
 */
export function canBatchProviderMetadata(
  provider: MetadataProvider
): provider is MetadataProvider &
  Required<Pick<MetadataProvider, "getSeriesMetadataBatch">> {
  return (
    typeof provider.getSeriesMetadataBatch === "function" &&
    (Object.prototype.hasOwnProperty.call(provider, "getSeriesMetadataBatch") ||
      !Object.prototype.hasOwnProperty.call(provider, "getSeriesMetadata"))
  );
}

export async function fetchProviderMetadataBatch(
  providerId: string,
  providerSeriesIds: string[],
  credentials: Record<string, Record<string, string>>,
  signal?: AbortSignal,
  opts?: { skipVolumeCovers?: ReadonlySet<string>; bypassCache?: boolean }
): Promise<Map<string, SeriesMetadata> | null> {
  const provider = getProvider(providerId);
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);
  provider.setCredentials(credentials[providerId] ?? {});
  if (!canBatchProviderMetadata(provider)) return null;
  return provider.getSeriesMetadataBatch(providerSeriesIds, signal, opts);
}
