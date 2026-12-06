import type { QueryClient } from "@tanstack/react-query";
import { prefetchRouteQueries, stripRouteQuery } from "./authBootstrap";

/**
 * Route chunk loaders shared by `React.lazy` in App and the startup preload in
 * main.tsx, so both request the very same chunk. Each loader memoizes its
 * promise (and forgets a failed one, so a later navigation can retry).
 */
function memoImport<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    pending ??= load().catch((error: unknown) => {
      pending = null;
      throw error;
    });
    return pending;
  };
}

export const loadHome = memoImport(() => import("../pages/Home"));
export const loadLibraries = memoImport(() => import("../pages/Libraries"));
export const loadDownloader = memoImport(() => import("../pages/Downloader"));
export const loadJobs = memoImport(() => import("../pages/Jobs"));
export const loadSettings = memoImport(() => import("../pages/Settings"));

const ALL_ROUTE_LOADERS = [
  loadHome,
  loadLibraries,
  loadDownloader,
  loadJobs,
  loadSettings,
] as const;

/** Loader for the page a pathname renders (unknown paths redirect to Home). */
export function routeChunkFor(pathname: string): () => Promise<unknown> {
  const clean = stripRouteQuery(pathname);
  if (clean === "/libraries" || clean.startsWith("/libraries/"))
    return loadLibraries;
  if (clean === "/downloader") return loadDownloader;
  if (clean === "/jobs") return loadJobs;
  if (clean === "/settings") return loadSettings;
  return loadHome;
}

/** Start fetching the current route's chunk while the auth check is still in flight. */
export function preloadRouteChunk(pathname: string): void {
  void routeChunkFor(pathname)().catch(() => {
    /* React.lazy retries and surfaces the error when the route renders. */
  });
}

/**
 * Warm a target route's lazy JS chunk and lightweight primary queries on hover
 * or focus so clicking the link resolves from memory when possible.
 */
export function prefetchRoute(to: string, queryClient?: QueryClient): void {
  preloadRouteChunk(to);
  if (queryClient) {
    prefetchRouteQueries(queryClient, to);
  }
}

function isConstrainedConnection(): boolean {
  if (typeof navigator === "undefined" || !("connection" in navigator)) {
    return false;
  }
  const connection: unknown = Reflect.get(navigator, "connection");
  if (!connection || typeof connection !== "object") return false;
  const saveData: unknown = Reflect.get(connection, "saveData");
  const effectiveType: unknown = Reflect.get(connection, "effectiveType");
  return (
    saveData === true || effectiveType === "2g" || effectiveType === "slow-2g"
  );
}

/**
 * After startup settles (~1.5s), pre-warm the remaining lazy route chunks during
 * browser idle slices unless the user enabled Data Saver or is on a 2G link.
 */
export function scheduleIdleRoutePrefetch(): () => void {
  if (typeof window === "undefined" || isConstrainedConnection()) {
    return () => {};
  }
  let cancelled = false;
  let stepTimer: number | null = null;
  let idleId: number | null = null;
  let index = 0;

  const pumpNext = () => {
    idleId = null;
    stepTimer = null;
    if (cancelled || index >= ALL_ROUTE_LOADERS.length) return;
    const loader = ALL_ROUTE_LOADERS[index++];
    void loader().catch(() => {
      /* React.lazy handles any load failure when navigated */
    });
    if (index < ALL_ROUTE_LOADERS.length) scheduleNext();
  };

  const scheduleNext = () => {
    if (cancelled) return;
    if (typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(pumpNext, { timeout: 2000 });
    } else {
      stepTimer = window.setTimeout(pumpNext, 150);
    }
  };

  const settleTimer = window.setTimeout(scheduleNext, 1500);
  return () => {
    cancelled = true;
    window.clearTimeout(settleTimer);
    if (stepTimer !== null) window.clearTimeout(stepTimer);
    if (idleId !== null && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(idleId);
    }
  };
}
