import type { DoujinSource } from "../../lib/api/doujin";
import type { ProviderSearch } from "../../lib/searchTranslation";
import {
  DOUJIN_PROVIDER_DESCRIPTORS,
  DOUJIN_SORTS,
  doujinProviderDescriptors,
  type DoujinProviderDescriptor,
  isUnifiedSort,
} from "../../../../server/src/contracts/doujinProviders/index";
import { isDoujinSource } from "../../../../server/src/contracts/doujin";
import {
  anyOf,
  isNumber,
  isString,
  isStringArray,
  literal,
  maybe,
  nullable,
  objectOf,
  optional,
  type Guard,
  type Guarded,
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

/** Discover's Better editions tab, where a Better Edition Search's finds are listed. */
export const BETTER_EDITIONS_TAB = "/downloader?tab=better-editions";

const DOWNLOADER_TABS = [
  "search",
  "recommend",
  "watched",
  "better-editions",
  "manager",
] as const;

const isProviderSearch: Guard<ProviderSearch> = objectOf({
  query: isString,
  searchKey: nullable(isString),
  sort: literal(...DOUJIN_SORTS),
});

const isDownloaderState = objectOf({
  tab: optional(literal(...DOWNLOADER_TABS)),
  scope: optional(anyOf(literal("all"), isDoujinSource)),
  source: optional(isDoujinSource),
  page: optional(isNumber),
  searches: optional(
    objectOf(descriptorFact(() => optional(isProviderSearch)))
  ),
  translationNotice: maybe(
    objectOf({ query: isString, issues: isStringArray })
  ),
  /** Unified-search draft and committed query — isolated from native search
   *  state. Only non-sensitive text; dead server cursors are never persisted. */
  unifiedQuery: optional(isString),
  unifiedSearchKey: maybe(isString),
  /** The All sources sort, remembered like a source's own sort. */
  unifiedSort: optional(isUnifiedSort),
});
export type DownloaderStateCache = Guarded<typeof isDownloaderState>;

/**
 * The downloader's session state. Session storage outlives deploys, so state
 * this build does not understand is dropped.
 */
export function readDownloaderState(): DownloaderStateCache {
  try {
    const stored: unknown = JSON.parse(
      sessionStorage.getItem(DOWNLOADER_STATE_KEY) ?? "{}"
    );
    return isDownloaderState(stored) ? stored : {};
  } catch {
    return {};
  }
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
