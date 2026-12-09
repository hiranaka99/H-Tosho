/**
 * Index of Doujin Provider descriptors: the single place server and web code
 * look up a Doujin Provider's own facts. Pure module (see `types.ts`).
 */

import type { DoujinSource } from "../doujin.js";
import { isOneOf } from "../guards.js";
import { ehentaiDescriptor } from "./ehentai.js";
import { hitomiDescriptor } from "./hitomi.js";
import { nhentaiDescriptor } from "./nhentai.js";
import { webUrl } from "./reference.js";
import type {
  DoujinProviderDescriptor,
  DoujinSort,
  DoujinSortOption,
  GalleryReference,
} from "./types.js";

export type {
  DoujinProviderCapabilities,
  DoujinProviderDescriptor,
  DoujinSort,
  DoujinSortOption,
  GalleryReference,
  GalleryReferenceOptions,
} from "./types.js";
export { galleryKey } from "./reference.js";
export { DOUJIN_SORTS } from "./types.js";

export const doujinProviderDescriptors = {
  hitomi: hitomiDescriptor,
  nhentai: nhentaiDescriptor,
  ehentai: ehentaiDescriptor,
} as const satisfies Record<DoujinSource, DoujinProviderDescriptor>;

/** Every descriptor, in the registered Doujin Provider order. */
export const DOUJIN_PROVIDER_DESCRIPTORS: readonly DoujinProviderDescriptor[] =
  Object.values(doujinProviderDescriptors);

/** Doujin Providers whose searches can be watched, in registered order. */
export const WATCHABLE_DOUJIN_SOURCES: readonly DoujinSource[] =
  DOUJIN_PROVIDER_DESCRIPTORS.filter((d) => d.capabilities.watch).map(
    (d) => d.id
  );

/** Doujin Providers that supply recommendation candidates. */
export const RECOMMENDING_DOUJIN_SOURCES: readonly DoujinSource[] =
  DOUJIN_PROVIDER_DESCRIPTORS.filter((d) => d.capabilities.recommend).map(
    (d) => d.id
  );

/**
 * The All sources (unified) search sort menu: only orderings that both Hitomi
 * and nHentai offer natively, under the same sort ids. A lane whose Doujin
 * Provider does not offer the chosen sort is skipped, never reordered.
 */
export const UNIFIED_SORTS = [
  { value: "default", label: "Newest" },
  { value: "popular-today", label: "Popular — today" },
  { value: "popular-week", label: "Popular — this week" },
  { value: "popular-month", label: "Popular — this month" },
] as const satisfies readonly DoujinSortOption[];
export type UnifiedSort = (typeof UNIFIED_SORTS)[number]["value"];

/** Whether a value names an All sources sort. */
export function isUnifiedSort(value: unknown): value is UnifiedSort {
  return UNIFIED_SORTS.some((sort) => sort.value === value);
}

/** Whether a Doujin Provider id names one whose searches can be watched. */
export function canWatchDoujinSource(source: unknown): boolean {
  return isOneOf(WATCHABLE_DOUJIN_SOURCES, source);
}

/**
 * Recognise a gallery reference. With a known Doujin Provider, its descriptor
 * also accepts a bare gallery ID; without one, only gallery URLs are
 * recognised, since a bare number could belong to any Doujin Provider.
 */
export function parseGalleryReference(
  input: unknown,
  source?: DoujinSource
): GalleryReference | null {
  if (source)
    return doujinProviderDescriptors[source].parseGalleryReference(input, {
      bareId: true,
    });
  for (const descriptor of DOUJIN_PROVIDER_DESCRIPTORS) {
    const ref = descriptor.parseGalleryReference(input);
    if (ref) return ref;
  }
  return null;
}

/**
 * Whether a Doujin Provider's cover URL must be served through the media proxy
 * for the browser to load it, as its descriptor declares. Only absolute
 * http(s) URLs qualify; anything else is left as it is.
 */
export function coverNeedsProxy(
  source: DoujinSource,
  coverUrl: string
): boolean {
  const url = webUrl(coverUrl);
  if (!url) return false;
  const hosts = doujinProviderDescriptors[source].proxiedCoverHosts;
  return hosts === "all" || hosts.includes(url.hostname.toLowerCase());
}

/**
 * Every gallery URL inside free text, such as a Kavita series' web links or a
 * ComicInfo `Web` field, in order of appearance. Bare IDs in text are never
 * references.
 */
export function galleryReferencesInText(
  text: string | null | undefined
): GalleryReference[] {
  if (!text) return [];
  return [...text.matchAll(/https?:\/\/[^\s<>"',;]+/gi)].flatMap(
    ([value]) => parseGalleryReference(value) ?? []
  );
}

/**
 * The sort to use for a requested value: the value itself when the Doujin
 * Provider advertises it, otherwise `default`. Saved searches, stale sessions
 * and unknown request values therefore fall back without an error.
 */
export function offeredSort(source: DoujinSource, value: unknown): DoujinSort {
  return (
    doujinProviderDescriptors[source].sorts.find((sort) => sort.value === value)
      ?.value ?? "default"
  );
}
