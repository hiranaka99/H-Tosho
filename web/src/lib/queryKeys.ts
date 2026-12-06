/**
 * The query keys a Settle can make stale, defined once.
 *
 * The Settle tracker refreshes data by these keys, so every query and every
 * refresh of the same data must build its key here: a key spelled out by hand
 * elsewhere silently stops being refreshed when a Task or download settles.
 * Called without an argument, a scoped key is the prefix that matches every
 * scope (React Query matches keys by prefix).
 */
export const QUERY_STALE_TIME = {
  /** Polled sidebar indicators (~55s window aligns with 60s background polls). */
  SIDEBAR_POLL: 55_000,
  /** Configuration and Settle/mutation-managed queries (5 minutes). */
  CONFIG: 5 * 60_000,
} as const;

export const queryKeys = {
  /** The Task list (`GET /jobs`), polled by the Settle tracker. */
  jobs: () => ["jobs"] as const,
  /** One Task's details and logs. */
  job: (id?: number | null) => scoped("job", id),
  libraries: () => ["libraries"] as const,
  /** A library's series shelf, or the needs-review shelf. */
  librarySeries: (scope?: number | "review" | null) =>
    scoped("library-series", scope),
  libraryOverride: (libraryId?: number | null) =>
    scoped("library-override", libraryId),
  /** The count of low-confidence matches shown beside Libraries. */
  lowConfidence: () => ["low-confidence"] as const,
  /** One series' Kavita metadata and stored match. */
  series: (id?: number | null) => scoped("series", id),
  homeMatches: () => ["home-matches"] as const,
  homeUpdates: () => ["home-updates"] as const,
  homeActivity: () => ["home-activity"] as const,
  /** Completed galleries, for Downloaded badges. */
  downloadsCompleted: () => ["downloads-completed"] as const,
  downloadsHistory: () => ["downloads-history"] as const,
  /** Kavita import state for the given completed downloads. */
  downloadsLibrary: (ids?: string) => scoped("downloads-library", ids),
  watchedSearches: () => ["watched-searches"] as const,
  /** Galleries found by watched searches, in one of its views. */
  watchedGalleryFeed: (...scope: unknown[]) =>
    ["watched-gallery-feed", ...scope] as const,
  /** What a Better Edition Search stored: its finds, in any view, and their count. */
  betterEditions: (...scope: unknown[]) =>
    ["better-editions", ...scope] as const,
  /** The Kavita libraries ticked for a Better Edition Search. No Task changes them. */
  betterEditionLibraries: () => ["better-edition-libraries"] as const,
  /** Kavita's libraries by name, as the Discover library pickers list them. */
  recommendationLibraries: () => ["recommendation-libraries"] as const,
};

/** `[root]` without a scope (the prefix of every scope), else `[root, scope]`. */
function scoped<const Root extends string, Scope>(
  root: Root,
  scope: Scope | undefined
): readonly [Root] | readonly [Root, Scope] {
  return scope === undefined ? [root] : [root, scope];
}
