import type { QueryClient } from "@tanstack/react-query";
import type { RequestSignalOption } from "./api/core";
import { doujinProviders } from "./api/doujin";
import { downloadsCompleted } from "./api/downloads";
import { watchedGalleryFeed, watchedSearchSummaries } from "./api/following";
import {
  betterEditionWaitingCount,
  homeActivity,
  homeMatches,
  homeUpdates,
} from "./api/home";
import { jobs } from "./api/jobs";
import { kavitaStatus, libraries, lowConfidenceCount } from "./api/libraries";
import { downloaderSettings, providers, settings } from "./api/settings";
import { QUERY_STALE_TIME, queryKeys } from "./queryKeys";

export const AUTH_SESSION_HINT_KEY = "h-tosho:auth-hint";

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

function defaultSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function readAuthSessionHint(
  storage: Storage | null = defaultSessionStorage()
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(AUTH_SESSION_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeAuthSessionHint(
  authenticated: boolean,
  storage: Storage | null = defaultSessionStorage()
): void {
  if (!storage) return;
  try {
    if (authenticated) {
      storage.setItem(AUTH_SESSION_HINT_KEY, "1");
    } else {
      storage.removeItem(AUTH_SESSION_HINT_KEY);
    }
  } catch {
    /* ignore quota or storage-restricted environments */
  }
}

interface RoutePrefetchEntry {
  readonly queryKey: readonly unknown[];
  readonly load: (options: RequestSignalOption) => Promise<unknown>;
  readonly staleTime?: number;
  readonly landingOnly?: boolean;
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
    queryKey: ["downloader-settings"],
    load: downloaderSettings,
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
    queryKey: queryKeys.watchedGalleryFeed("home"),
    load: (opts) =>
      watchedGalleryFeed(
        { view: "inbox", offset: 0, limit: 4, includeWatches: false },
        opts
      ),
    landingOnly: true,
  },
  {
    queryKey: queryKeys.homeActivity(),
    load: homeActivity,
    landingOnly: true,
  },
  {
    queryKey: queryKeys.downloadsCompleted(),
    load: downloadsCompleted,
    staleTime: QUERY_STALE_TIME.CONFIG,
    landingOnly: true,
  },
  {
    queryKey: queryKeys.lowConfidence(),
    load: lowConfidenceCount,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
    landingOnly: true,
  },
  {
    queryKey: queryKeys.betterEditions("count"),
    load: betterEditionWaitingCount,
    staleTime: QUERY_STALE_TIME.CONFIG,
    landingOnly: true,
  },
];

/** Strip query string and hash fragment from a route string before matching. */
export function stripRouteQuery(to: string): string {
  const clean = to.split(/[?#]/, 1)[0];
  return clean || "/";
}

function entriesForPath(path: string): readonly RoutePrefetchEntry[] {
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
  options: { landing?: boolean; suppressUnauthorized?: boolean } = {}
): void {
  const path = stripRouteQuery(to);
  const { landing = false, suppressUnauthorized = false } = options;
  for (const entry of entriesForPath(path)) {
    if (!landing && entry.landingOnly) continue;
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
 * when `sessionStorage` indicates an active session, without firing
 * `htosho:unauthorized` if the cookie expired server-side.
 */
export function prefetchLandingRouteData(
  queryClient: QueryClient,
  pathname: string
): void {
  prefetchRouteQueries(queryClient, stripRouteQuery(pathname), {
    landing: true,
    suppressUnauthorized: true,
  });
}
