import type { DoujinSource, DoujinSort } from "../../lib/api";
import type { TranslationLink } from "../../lib/searchTranslation";
import {
  DOUJIN_PROVIDER_DESCRIPTORS,
  doujinProviderDescriptors,
} from "../../../../server/src/contracts/doujinProviders/index";

const descriptorFact = <T>(
  fact: (descriptor: (typeof DOUJIN_PROVIDER_DESCRIPTORS)[number]) => T
) =>
  Object.fromEntries(
    DOUJIN_PROVIDER_DESCRIPTORS.map((d) => [d.id, fact(d)])
  ) as Record<DoujinSource, T>;

/** Every Doujin Provider, in registry order, labelled by its descriptor. */
export const SOURCE_OPTIONS: { id: DoujinSource; label: string }[] =
  DOUJIN_PROVIDER_DESCRIPTORS.map((d) => ({ id: d.id, label: d.name }));

/** Display accent per Doujin Provider, from its descriptor. */
export const SOURCE_COLORS = descriptorFact((d) => d.color);

const DOWNLOADER_STATE_KEY = "h-tosho:downloader-state";
export type DownloaderTab = "search" | "recommend" | "watched" | "manager";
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
}

export function readDownloaderState(): DownloaderStateCache {
  try {
    return JSON.parse(
      sessionStorage.getItem(DOWNLOADER_STATE_KEY) ?? "{}"
    ) as DownloaderStateCache;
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
