import type {
  DoujinSort,
  DoujinSource,
  UnifiedSort,
} from "../../lib/api/doujin";
import type {
  ProviderSearch,
  TranslationLink,
} from "../../lib/searchTranslation";
import {
  DOUJIN_PROVIDER_DESCRIPTORS,
  DOUJIN_SORTS,
  doujinProviderDescriptors,
  type DoujinProviderDescriptor,
  isUnifiedSort,
} from "../../../../server/src/contracts/doujinProviders/index";
import { isDoujinSource } from "../../../../server/src/contracts/doujin";
import {
  isOneOf,
  isRecord,
  isStringArray,
  parseJsonRecord,
} from "../../../../server/src/contracts/guards";

/** One fact per Doujin Provider; a new provider must be added here to type-check. */
const descriptorFact = <T>(
  fact: (descriptor: DoujinProviderDescriptor) => T
): Record<DoujinSource, T> => ({
  hitomi: fact(doujinProviderDescriptors.hitomi),
  nhentai: fact(doujinProviderDescriptors.nhentai),
  ehentai: fact(doujinProviderDescriptors.ehentai),
});

/** Every Doujin Provider, in registry order, labelled by its descriptor. */
export const SOURCE_OPTIONS: { id: DoujinSource; label: string }[] =
  DOUJIN_PROVIDER_DESCRIPTORS.map((d) => ({ id: d.id, label: d.name }));

/** Display accent per Doujin Provider, from its descriptor. */
export const SOURCE_COLORS = descriptorFact((d) => d.color);

const DOWNLOADER_STATE_KEY = "h-tosho:downloader-state";
const FOLLOWING_SCROLL_PREFIX = "h-tosho:following-scroll:";
export type DownloaderTab = (typeof DOWNLOADER_TABS)[number];
/** Search scope: every source at once, or one provider with its own sort and Watch. */
export type SearchScope = "all" | DoujinSource;

export interface DownloaderStateCache {
  /** Older sessions may still hold the retired 'unified' tab id. */
  tab?: DownloaderTab | "unified";
  scope?: SearchScope;
  source?: DoujinSource;
  query?: string;
  searchKey?: string | null;
  sort?: DoujinSort;
  page?: number;
  searches?: Partial<
    Record<
      DoujinSource,
      { query: string; searchKey: string | null; sort: DoujinSort }
    >
  >;
  translation?: TranslationLink | null;
  /** Unified-search draft and committed query — isolated from native search
   *  state. Only non-sensitive text; dead server cursors are never persisted. */
  unifiedQuery?: string;
  unifiedSearchKey?: string | null;
  /** The All sources sort, remembered like a source's own sort. */
  unifiedSort?: UnifiedSort;
}

/** Discover's Better editions tab, where a Better Edition Search's finds are listed. */
export const BETTER_EDITIONS_TAB = "/downloader?tab=better-editions";

const DOWNLOADER_TABS = [
  "search",
  "recommend",
  "watched",
  "better-editions",
  "manager",
] as const;

const textOrNull = (value: unknown): string | null | undefined =>
  value === null || typeof value === "string" ? value : undefined;

function parseProviderSearch(value: unknown): ProviderSearch | undefined {
  if (!isRecord(value) || typeof value.query !== "string") return undefined;
  const searchKey = textOrNull(value.searchKey);
  return {
    query: value.query,
    searchKey: searchKey ?? null,
    sort: isOneOf(DOUJIN_SORTS, value.sort) ? value.sort : "default",
  };
}

function parseTranslation(value: unknown): TranslationLink | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const input = parseProviderSearch(value.input);
  const output = parseProviderSearch(value.output);
  return isDoujinSource(value.from) &&
    isDoujinSource(value.to) &&
    input &&
    output &&
    isStringArray(value.issues)
    ? { from: value.from, to: value.to, input, output, issues: value.issues }
    : undefined;
}

/**
 * The downloader's session state. Session storage outlives deploys, so each
 * field is kept only when it still has a value this build understands.
 */
export function readDownloaderState(): DownloaderStateCache {
  let stored: Record<string, unknown> | undefined;
  try {
    stored = parseJsonRecord(
      sessionStorage.getItem(DOWNLOADER_STATE_KEY) ?? "{}"
    );
  } catch {
    return {};
  }
  if (!stored) return {};
  const { tab, scope, source, query, sort, page, searches } = stored;
  const searchKey = textOrNull(stored.searchKey);
  const translation = parseTranslation(stored.translation);
  const unifiedSearchKey = textOrNull(stored.unifiedSearchKey);
  const savedSearches: DownloaderStateCache["searches"] = {};
  if (isRecord(searches))
    for (const [key, value] of Object.entries(searches)) {
      const search = parseProviderSearch(value);
      if (isDoujinSource(key) && search) savedSearches[key] = search;
    }
  return {
    ...(isOneOf(DOWNLOADER_TABS, tab) || tab === "unified" ? { tab } : {}),
    ...(scope === "all" || isDoujinSource(scope) ? { scope } : {}),
    ...(isDoujinSource(source) ? { source } : {}),
    ...(typeof query === "string" ? { query } : {}),
    ...(searchKey !== undefined ? { searchKey } : {}),
    ...(isOneOf(DOUJIN_SORTS, sort) ? { sort } : {}),
    ...(typeof page === "number" ? { page } : {}),
    ...(isRecord(searches) ? { searches: savedSearches } : {}),
    ...(translation !== undefined ? { translation } : {}),
    ...(typeof stored.unifiedQuery === "string"
      ? { unifiedQuery: stored.unifiedQuery }
      : {}),
    ...(unifiedSearchKey !== undefined ? { unifiedSearchKey } : {}),
    ...(isUnifiedSort(stored.unifiedSort)
      ? { unifiedSort: stored.unifiedSort }
      : {}),
  };
}

/** A remembered tab, when it is one this build still has. */
export function isDownloaderTab(value: unknown): value is DownloaderTab {
  return isOneOf(DOWNLOADER_TABS, value);
}

export function writeDownloaderState(update: Partial<DownloaderStateCache>) {
  sessionStorage.setItem(
    DOWNLOADER_STATE_KEY,
    JSON.stringify({ ...readDownloaderState(), ...update })
  );
}

/** Save the inner scroll container's position on a Following history entry. */
export function writeFollowingScrollTop(key: string, top: number) {
  try {
    sessionStorage.setItem(`${FOLLOWING_SCROLL_PREFIX}${key}`, String(top));
  } catch {
    // Searching still works if the browser cannot store the scroll position.
  }
}

export function readFollowingScrollTop(key: string): number | undefined {
  try {
    const raw = sessionStorage.getItem(`${FOLLOWING_SCROLL_PREFIX}${key}`);
    const top = raw === null ? NaN : Number(raw);
    return Number.isFinite(top) ? top : undefined;
  } catch {
    return undefined;
  }
}

/** The sorts a source offers, from its descriptor (sent as a separate field —
 *  the search box never shows the syntax). */
export const sortsFor = (src: DoujinSource) =>
  doujinProviderDescriptors[src].sorts;

/** Human-facing display name for a Doujin Provider, from its descriptor. */
export const SOURCE_LABELS = descriptorFact((d) => d.name);

export type DownloadSetup = {
  status: "loading" | "error" | "missing" | "ready";
  directory?: string;
  format?: "cbz" | "folder";
  onRetry: () => void;
};
export const DOWNLOADER_SETTINGS_URL = "/settings?tab=downloads";
/** Source accounts and keys (E-Hentai cookies, nHentai key) live under Settings → Sources. */
export const SOURCE_SETTINGS_URL = "/settings?tab=sources";
export const EHENTAI_ACCOUNT_SETTINGS_URL =
  "/settings?tab=sources#ehentai-account";
