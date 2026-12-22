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
  /** Kavita stores the id of this entry, or of one it is linked to, for the series. */
  idInKavita?: boolean;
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
    ...(readField(value, "idInKavita") === true ? { idInKavita: true } : {}),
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
   * work fits as well. An entry Kavita stores the id of needs less: see
   * `knownMatch()`.
   */
  certain: boolean;
  /** Other candidates the Metadata Providers link to the best one as the same work. */
  sameWork: CandidateMatch[];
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
  /** The entries Kavita stores ids for: provider id to series id. */
  knownEntries?: Record<string, string>;
  /** Search query override (defaults to series name). */
  query?: string;
  /** Threshold override. */
  threshold?: number;
  /** Search providers concurrently and try more fallback parts for Identify and suggestions. */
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
  /** The work's entry on each Metadata Provider, this one's included, as far as it is linked. */
  entries: Record<string, string>;
  /** The series doesn't look like this kind of entry, so it loses a title tie. */
  unlikely: boolean;
}

/** Longer than nearly every one-shot, and shorter than one collected volume. */
const LONGER_THAN_ONE_SHOT_PAGES = 150;
/** A series name that says its copy may be a coloured edition. */
const NAMES_COLOR = /\bcolou?r|カラー|彩色/iu;

/**
 * Whether the series is evidently not this kind of entry: a one-shot when it
 * has far more pages, or a coloured edition its name doesn't mention.
 */
const isUnlikely = (
  series: Pick<KavitaSeries, "name" | "pages">,
  { oneShot, colored }: SearchResult
): boolean =>
  (oneShot === true && (series.pages ?? 0) > LONGER_THAN_ONE_SHOT_PAGES) ||
  (colored === true && !NAMES_COLOR.test(series.name));

/**
 * Compare the entries two sources name for a work, by Metadata Provider. They
 * are "same" when they name the same entry on at least one provider and
 * different entries on none.
 */
function compareEntries(
  a: Record<string, string>,
  b: Record<string, string>
): "same" | "different" | "unrelated" {
  const shared = Object.keys(a).filter((id) => Object.hasOwn(b, id));
  if (!shared.length) return "unrelated";
  return shared.every((id) => a[id] === b[id]) ? "same" : "different";
}

/**
 * Whether two candidates are one work. Two entries of one provider, such as a
 * coloured edition, stay apart.
 */
const isSameWork = (a: ScoredCandidate, b: ScoredCandidate): boolean =>
  compareEntries(a.entries, b.entries) === "same";

/** Best first. Equal scores are compared by the titles as written. */
function byTitle(a: TitleComparison, b: TitleComparison): number {
  return b.score - a.score || b.originalScore - a.originalScore;
}

/**
 * In a manga library a novel loses a title tie, and in any library so does an
 * entry the series doesn't look like. Other entries still tie.
 */
function byTitleAndKind(
  a: ScoredCandidate,
  b: ScoredCandidate,
  preferredType?: MediaType
): number {
  return (
    byTitle(a.titles, b.titles) ||
    (preferredType === "MANGA"
      ? Number(a.match.type === "NOVEL") - Number(b.match.type === "NOVEL")
      : 0) ||
    Number(a.unlikely) - Number(b.unlikely)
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

/** An exact or near-exact title that no part number speaks against. */
const isNearExact = ({ titles }: ScoredCandidate): boolean =>
  titles.score >= CERTAIN_TITLE_SCORE &&
  (titles.partNumbers === "same" || titles.partNumbers === "none");

/**
 * The candidate to apply among those Kavita stores the id of, if any. The id
 * can come from a wrong link or guess, so the title must still be worth
 * suggesting and no other work may have a better, near-exact one.
 */
function knownMatch(
  candidates: readonly ScoredCandidate[],
  providerOrder: readonly string[],
  preferredType?: MediaType
): ScoredCandidate | undefined {
  const rank = (c: ScoredCandidate) =>
    providerOrder.indexOf(c.match.providerId);
  const order = (a: ScoredCandidate, b: ScoredCandidate) =>
    Number(a.unlikely) - Number(b.unlikely) ||
    rank(a) - rank(b) ||
    byTitle(a.titles, b.titles);
  const [first, second] = candidates
    .filter(
      (c) =>
        c.match.idInKavita &&
        c.titles.score >= AUTO_MATCH_THRESHOLD &&
        c.titles.partNumbers !== "different"
    )
    .toSorted(order);
  if (first === undefined || (second && order(first, second) === 0))
    return undefined;
  return candidates.some(
    (c) =>
      !c.match.idInKavita &&
      isNearExact(c) &&
      byTitleAndKind(c, first, preferredType) < 0
  )
    ? undefined
    : first;
}

/**
 * The candidate we may apply without a person choosing it, if any. Candidates
 * that fit equally well must all be the same work; the one from the first
 * Metadata Provider in `providerOrder` then stands for it.
 */
function certainMatch(
  [best, ...rest]: readonly ScoredCandidate[],
  providerOrder: readonly string[],
  preferredType?: MediaType
): ScoredCandidate | undefined {
  if (best === undefined || !isNearExact(best)) return undefined;
  const rank = (c: ScoredCandidate) =>
    providerOrder.indexOf(c.match.providerId);
  const [first, ...others] = [
    best,
    ...rest.filter((c) => byTitleAndKind(c, best, preferredType) === 0),
  ].toSorted((a, b) => rank(a) - rank(b));
  return others.every((other) => isSameWork(first, other)) ? first : undefined;
}

/**
 * Auto-matcher: evaluates providers in priority order and returns the best
 * candidate above threshold. Every eligible provider can contribute a tie.
 * When the full series name scores nothing usable, retries each
 * separator-delimited part of the name (see titleSearchParts) so compound
 * Kavita names like "Aizome - Fill With LOVE" still find their bare title.
 */
export async function autoMatch(
  series: Pick<KavitaSeries, "name" | "id" | "pages">,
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
  const knownEntries = options.knownEntries ?? {};
  const query = options.query ?? series.name;
  const candidates: ScoredCandidate[] = [];
  const searchedProviders: string[] = [];
  const errors: Record<string, string> = {};

  const scored = (r: SearchResult): ScoredCandidate => {
    // Score against every known title variant: folder names often match
    // a romanized or alternate title the display title misses. The best
    // scoring variant becomes the candidate's displayed title.
    const { titles, title } = bestVariant(series.name, r);
    const entries = { ...r.sameWork, [r.providerId]: r.providerSeriesId };
    return {
      match: {
        providerId: r.providerId,
        providerSeriesId: r.providerSeriesId,
        title,
        type: r.type,
        year: r.year,
        coverUrl: r.coverUrl,
        summary: r.summary,
        score: titles.score,
        ...(compareEntries(entries, knownEntries) === "same"
          ? { idInKavita: true }
          : {}),
      },
      titles,
      entries,
      unlikely: isUnlikely(series, r),
    };
  };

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
        out.push(scored(r));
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
    }
  };

  /** Read the entry Kavita stores the id of when the search didn't return it. */
  const addKnownEntry = async (): Promise<void> => {
    if (candidates.some((c) => c.match.idInKavita)) return;
    const provider = providers.find(({ id }) =>
      Object.hasOwn(knownEntries, id)
    );
    const id = provider && knownEntries[provider.id];
    if (
      !provider ||
      !id ||
      candidates.some((c) => c.entries[provider.id] === id)
    )
      return;
    try {
      provider.setCredentials(options.credentials[provider.id] ?? {});
      const meta = await provider.getSeriesMetadata(id, options.signal);
      const type = meta.type ?? "MANGA";
      if (options.type === "NOVEL" && type !== "NOVEL") return;
      candidates.push(
        scored({
          providerId: provider.id,
          providerSeriesId: id,
          title: meta.title,
          altTitles: meta.titleOptions,
          type,
          year: meta.year,
          coverUrl: meta.coverUrl,
          summary: meta.summary,
        })
      );
    } catch (err) {
      options.signal?.throwIfAborted();
      errors[provider.id] ??= err instanceof Error ? err.message : String(err);
    }
  };

  await searchProviders(query);
  await addKnownEntry();
  const known = () => candidates.some((c) => c.match.idInKavita);

  // No confident match with the full series name? Kavita names often concatenate
  // title + subtitle ("Aizome - Fill With LOVE") and provider title search can't
  // see through the compound string — retry each separator-delimited part so bare
  // titles still surface. Stop once a high-confidence match hits (or threshold
  // is met during background matching) so later parts do not stall on slow
  // providers.
  const bestScore = () =>
    candidates.reduce((m, c) => Math.max(m, c.titles.score), 0);
  if (bestScore() < threshold && (options.searchAll || !known())) {
    const exitBar = options.searchAll ? CERTAIN_TITLE_SCORE : threshold;
    for (const part of titleSearchParts(query)) {
      if (part === query) continue;
      await searchProviders(part);
      if (bestScore() >= exitBar) break;
    }
  }
  let merged = withoutDuplicates(candidates);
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
  // Kavita's entry comes first, unless only another title is worth suggesting.
  const tier = ({ match, titles }: ScoredCandidate) =>
    (titles.score >= threshold ? 2 : 0) + (match.idInKavita ? 1 : 0);
  merged.sort(
    (a, b) =>
      tier(b) - tier(a) ||
      byTitleAndKind(a, b, options.type) ||
      sharedTokens(b.match) - sharedTokens(a.match)
  );
  const order = providers.map((provider) => provider.id);
  let certain = known()
    ? knownMatch(merged, order, options.type)
    : certainMatch(merged, order, options.type);
  // Kavita names another entry on the same provider, so one of them is wrong.
  if (certain && compareEntries(certain.entries, knownEntries) === "different")
    certain = undefined;
  if (certain) merged = [certain, ...merged.filter((c) => c !== certain)];
  const top = merged[0];
  return {
    matched: !!top && (top.titles.score >= threshold || !!top.match.idInKavita),
    certain: !!certain,
    sameWork: merged
      .slice(1)
      .filter((c) => isSameWork(top, c))
      .map((c) => c.match),
    best: top?.match ?? null,
    bestTitles: top?.titles ?? null,
    equallyGood: merged
      .slice(1)
      .filter((c) => byTitleAndKind(c, top, options.type) === 0)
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
