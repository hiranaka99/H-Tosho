import type { QueryClient } from "@tanstack/react-query";
import type { RequestSignalOption } from "./api/core";
import { doujinProviders } from "./api/doujin";
import { downloadsCompleted } from "./api/downloads";
import { watchedGalleryFeed, watchedSearchSummaries } from "./api/following";
import { homeMatches, homeUpdates } from "./api/home";
import { jobs } from "./api/jobs";
import {
  kavitaStatus,
  libraries,
  lowConfidenceCount,
  librarySeries,
  libraryOverride,
  reviewSeries,
} from "./api/libraries";
import { getLibraryPathMappings, providers, settings } from "./api/settings";
import { QUERY_STALE_TIME, queryKeys } from "./queryKeys";

export {
  AUTH_SESSION_HINT_KEY,
  readAuthSessionHint,
  writeAuthSessionHint,
} from "./authSessionHint";

/**
 * Coalesces concurrent calls to an async operation onto a single in-flight
 * promise so bursts (e.g. multiple 401 responses) trigger one refresh.
 */
export function createSingleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return () => {
    inFlight ??= fn().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

interface RoutePrefetchEntry {
  readonly queryKey: readonly unknown[];
  readonly load: (options: RequestSignalOption) => Promise<unknown>;
  readonly staleTime?: number;
  readonly landingOnly?: boolean;
  readonly gallery?: boolean;
}

const LIBRARIES_PREFETCH: readonly RoutePrefetchEntry[] = [
  {
    queryKey: queryKeys.kavitaStatus(),
    load: kavitaStatus,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
  },
  {
    queryKey: queryKeys.libraries(),
    load: libraries,
    staleTime: QUERY_STALE_TIME.CONFIG,
  },
  {
    queryKey: queryKeys.lowConfidence(),
    load: lowConfidenceCount,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
  },
];

const JOBS_PREFETCH: readonly RoutePrefetchEntry[] = [
  { queryKey: queryKeys.jobs(), load: jobs },
];

const DOWNLOADER_PREFETCH: readonly RoutePrefetchEntry[] = [
  {
    queryKey: ["doujin-providers"],
    load: doujinProviders,
    staleTime: QUERY_STALE_TIME.CONFIG,
  },
  {
    queryKey: queryKeys.downloadsCompleted(),
    load: downloadsCompleted,
    staleTime: QUERY_STALE_TIME.CONFIG,
  },
  {
    queryKey: queryKeys.watchedSearchSummaries(),
    load: watchedSearchSummaries,
    landingOnly: true,
  },
];

const SETTINGS_PREFETCH: readonly RoutePrefetchEntry[] = [
  {
    queryKey: ["settings"],
    load: settings,
    staleTime: QUERY_STALE_TIME.CONFIG,
  },
  {
    queryKey: ["library-path-mappings"],
    load: getLibraryPathMappings,
    staleTime: QUERY_STALE_TIME.CONFIG,
  },
  {
    queryKey: queryKeys.kavitaStatus(),
    load: kavitaStatus,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
  },
  { queryKey: queryKeys.providers(), load: providers },
];

const HOME_PREFETCH: readonly RoutePrefetchEntry[] = [
  { queryKey: queryKeys.homeMatches(), load: homeMatches },
  { queryKey: queryKeys.homeUpdates(), load: homeUpdates },
  {
    gallery: true,
    queryKey: queryKeys.watchedGalleryFeed("home"),
    load: (opts) =>
      watchedGalleryFeed(
        { view: "inbox", offset: 0, limit: 4, includeWatches: false },
        opts
      ),
    landingOnly: true,
  },
];

/** Strip query string and hash fragment from a route string before matching. */
export function stripRouteQuery(to: string): string {
  const clean = to.split(/[?#]/, 1)[0];
  return clean || "/";
}

function entriesForPath(path: string): readonly RoutePrefetchEntry[] {
  const shelf = /^\/libraries\/(review|\d+)\/?$/.exec(path)?.[1];
  if (shelf === "review")
    return [
      ...LIBRARIES_PREFETCH,
      { queryKey: queryKeys.librarySeries("review"), load: reviewSeries },
    ];
  const libraryId = Number(shelf);
  if (Number.isSafeInteger(libraryId) && libraryId > 0)
    return [
      ...LIBRARIES_PREFETCH,
      {
        queryKey: queryKeys.librarySeries(libraryId),
        load: (opts) => librarySeries(libraryId, opts),
        staleTime: QUERY_STALE_TIME.CONFIG,
      },
      {
        queryKey: queryKeys.libraryOverride(libraryId),
        load: (opts) => libraryOverride(libraryId, opts),
        staleTime: QUERY_STALE_TIME.CONFIG,
      },
    ];
  if (path === "/libraries" || path.startsWith("/libraries/"))
    return LIBRARIES_PREFETCH;
  if (path === "/jobs") return JOBS_PREFETCH;
  if (path === "/downloader") return DOWNLOADER_PREFETCH;
  if (path === "/settings") return SETTINGS_PREFETCH;
  if (path === "/") return HOME_PREFETCH;
  return [];
}

/**
 * Shared route-query warmer used by both initial landing bootstrap and
 * pointer-enter/focus route prefetching.
 */
export function prefetchRouteQueries(
  queryClient: QueryClient,
  to: string,
  options: {
    landing?: "metadata" | "gallery";
    suppressUnauthorized?: boolean;
  } = {}
): void {
  const path = stripRouteQuery(to);
  const { landing, suppressUnauthorized = false } = options;
  for (const entry of entriesForPath(path)) {
    if (!landing && entry.landingOnly) continue;
    if (
      landing &&
      (landing === "gallery") !== (path === "/downloader" || !!entry.gallery)
    )
      continue;
    void queryClient.prefetchQuery({
      queryKey: entry.queryKey,
      queryFn: ({ signal }) =>
        entry.load({
          signal,
          ...(suppressUnauthorized ? { suppressUnauthorized: true } : {}),
        }),
      staleTime: entry.staleTime,
      retry: false,
    });
  }
}

/**
 * Speculatively warm primary React Query caches for the initial landing route
 * when `localStorage` indicates an active session, without firing
 * `htosho:unauthorized` if the cookie expired server-side. Gallery requests
 * wait for the authenticated choice even when the session hint is present.
 */
export function prefetchLandingRouteData(
  queryClient: QueryClient,
  pathname: string,
  landing: "metadata" | "gallery" = "metadata"
): void {
  prefetchRouteQueries(queryClient, stripRouteQuery(pathname), {
    landing,
    suppressUnauthorized: true,
  });
}
