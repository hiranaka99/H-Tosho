/**
 * Client state for the unified search tab (plan P2.5/P2.6).
 *
 * Isolated from the native per-source search state: draft + committed query
 * live here, results/cursor/lanes live in memory, and sessionStorage holds
 * only non-sensitive text. A restored committed query shows the page 1 it
 * finished minutes ago (kept in the query cache, so Back is instant), else it
 * starts a fresh server session; a restored page whose session has since
 * expired starts again when continued.
 * Responses carry their request sequence; a superseded or aborted response
 * can never replace a newer search. A new search streams: each provider's
 * cards are appended as it answers, and the final page fills in the rest.
 * Cards can arrive before their artists and tags (`detailsPending`); those
 * follow on the same stream, which outlives its page and any continuation.
 */
import * as React from "react";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "../../lib/api/core";
import {
  type DoujinSearchResult,
  type ProviderSearchStatus,
  type PublicDoujinSearchResult,
  type UnifiedSearchEntry,
  type UnifiedSort,
  type UnifiedSearchDetails,
  unifiedSearch,
} from "../../lib/api/doujin";
import { queryKeys } from "../../lib/queryKeys";
import { readDownloaderState, writeDownloaderState } from "./state";

/** Map the server's public DTO onto the web result type the cards consume. */
function toWebResult(pub: PublicDoujinSearchResult): DoujinSearchResult {
  return {
    source: pub.source,
    galleryId: pub.galleryId,
    title: pub.title,
    titleAlt: pub.titleAlt,
    groups: pub.groups,
    coverUrl: pub.coverUrl,
    tags: pub.tags,
    artists: pub.artists,
    language: pub.language,
    pageCount: pub.pageCount,
    uploadedAt: pub.uploadedAt,
    url: pub.url ?? undefined,
    ...(pub.detailsPending ? { detailsPending: true } : {}),
  };
}

const variantKey = (e: { source: string; galleryId: string }) =>
  `${e.source}:${e.galleryId}`;

function mapEdition(entry: UnifiedSearchEntry) {
  const primary = toWebResult(entry.primary);
  const variants = entry.variants.map((variant) => ({
    item:
      variantKey(variant) === variantKey(primary)
        ? primary
        : toWebResult({ ...variant, tags: [] }),
    position: variant.providerPosition,
  }));
  const items = variants.map(({ item }) => item);
  const byKey = new Map(items.map((item) => [variantKey(item), item]));
  const keys = [...new Set([variantKey(primary), ...byKey.keys()])];
  return { primary, variants, items, byKey, keys, first: items[0] ?? primary };
}

// applyEntries preserves unchanged entries and replaces a group when a new
// variant arrives. Selection, matching, cards and details share that lifetime.
const editions = new WeakMap<
  UnifiedSearchEntry,
  ReturnType<typeof mapEdition>
>();
export function editionFor(entry: UnifiedSearchEntry) {
  let edition = editions.get(entry);
  if (!edition) {
    edition = mapEdition(entry);
    editions.set(entry, edition);
  }
  return edition;
}

export type UnifiedStatus = "idle" | "searching" | "loading-more";
export interface UnifiedSessionError {
  message: string;
  kind: "query" | "session";
}

interface UnifiedState {
  draft: string;
  committed: string | null;
  /** The order the committed search (and the next one) asks for. */
  sort: UnifiedSort;
  status: UnifiedStatus;
  entries: UnifiedSearchEntry[];
  cursor: string | null;
  hasMore: boolean;
  loadedUniqueCount: number;
  totalUnique: number | null;
  providers: ProviderSearchStatus[];
  error: UnifiedSessionError | null;
  retrying: string | null;
}

const INITIAL: UnifiedState = {
  draft: "",
  committed: null,
  sort: "default",
  status: "idle",
  entries: [],
  cursor: null,
  hasMore: false,
  loadedUniqueCount: 0,
  totalUnique: null,
  providers: [],
  error: null,
  retrying: null,
};

type Action =
  | { type: "draft"; value: string }
  | { type: "sort"; sort: UnifiedSort }
  | { type: "start"; query: string }
  | { type: "clear" }
  | { type: "busy-more" }
  | {
      type: "progress";
      items: UnifiedSearchEntry[];
      updates: UnifiedSearchEntry[];
      loadedUniqueCount: number;
      providers: ProviderSearchStatus[];
    }
  | {
      type: "page";
      items: UnifiedSearchEntry[];
      updates: UnifiedSearchEntry[];
      cursor: string | null;
      hasMore: boolean;
      loadedUniqueCount: number;
      totalUnique: number | null;
      providers: ProviderSearchStatus[];
    }
  | ({ type: "details" } & UnifiedSearchDetails)
  | { type: "details-ended"; entryIds: ReadonlySet<string> }
  | { type: "retry"; source: string }
  | { type: "cancel" }
  | { type: "fail"; error: UnifiedSessionError };

/** Merge a late group update into a delivered entry without moving it: the
 *  primary stays stable (P2.3.9) and duplicate variants are dropped. */
function mergeEntry(
  existing: UnifiedSearchEntry,
  update: UnifiedSearchEntry
): UnifiedSearchEntry {
  const seen = new Set(existing.variants.map(variantKey));
  const extra = update.variants.filter((v) => !seen.has(variantKey(v)));
  return extra.length
    ? { ...existing, variants: [...existing.variants, ...extra] }
    : existing;
}

/** Append new cards and merge updates. A card already shown (sent by a
 *  progress event, then repeated by the final page) keeps its position and
 *  only gains variants it lacks. */
function applyEntries(
  current: UnifiedSearchEntry[],
  items: UnifiedSearchEntry[],
  updates: UnifiedSearchEntry[]
): UnifiedSearchEntry[] {
  const index = new Map(current.map((e, i) => [e.entryId, i]));
  const entries = [...current];
  for (const item of items) {
    const idx = index.get(item.entryId);
    if (idx === undefined) {
      index.set(item.entryId, entries.length);
      entries.push(item);
    } else {
      entries[idx] = mergeEntry(entries[idx], item);
    }
  }
  for (const update of updates) {
    const idx = index.get(update.entryId);
    if (idx !== undefined) entries[idx] = mergeEntry(entries[idx], update);
  }
  return entries;
}

// oxlint-disable-next-line typescript/consistent-return -- every case of the exhaustive switch returns
export function reducer(state: UnifiedState, action: Action): UnifiedState {
  switch (action.type) {
    case "draft":
      return { ...state, draft: action.value };
    case "sort":
      return { ...state, sort: action.sort };
    case "start":
      return {
        ...INITIAL,
        draft: state.draft,
        sort: state.sort,
        committed: action.query,
        status: "searching",
        totalUnique: null,
      };
    case "clear":
      return { ...INITIAL, draft: state.draft, sort: state.sort };
    case "busy-more":
      return { ...state, status: "loading-more" };
    case "progress":
      // Only a search still in flight takes partial results.
      if (state.status !== "searching") return state;
      return {
        ...state,
        entries: applyEntries(state.entries, action.items, action.updates),
        loadedUniqueCount: action.loadedUniqueCount,
        providers: action.providers,
      };
    case "page": {
      return {
        ...state,
        entries: applyEntries(state.entries, action.items, action.updates),
        cursor: action.cursor,
        hasMore: action.hasMore,
        loadedUniqueCount: action.loadedUniqueCount,
        totalUnique: action.totalUnique ?? null,
        providers: action.providers,
        status: "idle",
        error: null,
        retrying: null,
      };
    }
    case "details": {
      const updates = new Map(action.updates.map((e) => [e.entryId, e]));
      const removed = new Set(action.removed);
      return {
        ...state,
        entries: state.entries
          .filter((e) => !removed.has(e.entryId))
          .map((e) => updates.get(e.entryId) ?? e),
        loadedUniqueCount: action.loadedUniqueCount,
        totalUnique:
          state.totalUnique === null ? null : action.loadedUniqueCount,
      };
    }
    case "details-ended":
      return state.entries.some(
        (e) => e.primary.detailsPending && action.entryIds.has(e.entryId)
      )
        ? {
            ...state,
            entries: state.entries.map((e) =>
              e.primary.detailsPending && action.entryIds.has(e.entryId)
                ? { ...e, primary: { ...e.primary, detailsPending: false } }
                : e
            ),
          }
        : state;
    case "retry":
      return { ...state, status: "loading-more", retrying: action.source };
    case "cancel":
      // The current request was aborted without being replaced (the hook
      // unmounted). Leave the busy state so the search can start again.
      return { ...state, status: "idle", retrying: null };
    case "fail":
      return { ...state, status: "idle", error: action.error, retrying: null };
  }
}

/** The server no longer knows the cursor: the search has to start again. */
function isLostSession(e: unknown): e is ApiError {
  const kind = e instanceof ApiError ? e.details.kind : undefined;
  return kind === "expired" || kind === "stale" || kind === "invalidated";
}

function classifyError(e: unknown): UnifiedSessionError | null {
  if (e instanceof DOMException && e.name === "AbortError") return null;
  if (isLostSession(e)) return { message: e.message, kind: "session" };
  if (e instanceof ApiError) {
    return { message: e.message, kind: e.status === 400 ? "query" : "session" };
  }
  return {
    message: e instanceof Error ? e.message : String(e),
    kind: "session",
  };
}

/** How long Back restores a finished page 1 instead of searching again. */
export const UNIFIED_SNAPSHOT_TTL_MS = 3 * 60_000;

type UnifiedSnapshot = Pick<
  UnifiedState,
  | "entries"
  | "cursor"
  | "hasMore"
  | "loadedUniqueCount"
  | "totalUnique"
  | "providers"
>;

/** Keep a finished page 1 so returning to its query shows it at once. */
export function saveUnifiedSnapshot(
  queryClient: QueryClient,
  state: UnifiedState,
  now = Date.now()
): void {
  if (!state.committed || state.status !== "idle" || state.error) return;
  if (state.entries.length === 0) return;
  const snapshot: UnifiedSnapshot = {
    entries: state.entries,
    cursor: state.cursor,
    hasMore: state.hasMore,
    loadedUniqueCount: state.loadedUniqueCount,
    totalUnique: state.totalUnique,
    providers: state.providers,
  };
  queryClient.setQueryData(
    queryKeys.unifiedSearchSnapshot(state.committed, state.sort),
    snapshot,
    { updatedAt: now }
  );
}

/** The tab's state on mount: the committed query's recent page 1 under the
 *  same sort when one is cached, otherwise nothing yet (the hook then
 *  searches). */
export function initialUnifiedState(
  queryClient: QueryClient,
  restored: { draft: string; committed: string | null; sort?: UnifiedSort },
  now = Date.now()
): UnifiedState {
  const state = {
    ...INITIAL,
    ...restored,
    sort: restored.sort ?? INITIAL.sort,
  };
  if (!state.committed) return state;
  const cached = queryClient.getQueryState<UnifiedSnapshot>(
    queryKeys.unifiedSearchSnapshot(state.committed, state.sort)
  );
  if (!cached?.data || now - cached.dataUpdatedAt > UNIFIED_SNAPSHOT_TTL_MS)
    return state;
  return { ...state, ...cached.data };
}

function abortAll(requests: Set<AbortController>) {
  for (const controller of requests) controller.abort();
  requests.clear();
}

/** Complete a page's cards as their artists and tags arrive. */
async function takeDetails(
  items: UnifiedSearchEntry[],
  details: AsyncIterable<UnifiedSearchDetails>,
  signal: AbortSignal,
  dispatch: React.Dispatch<Action>
) {
  try {
    for await (const update of details) {
      if (signal.aborted) return;
      dispatch({ ...update, type: "details" });
    }
  } catch {
    // The cards stay useful without them.
  }
  if (signal.aborted) return;
  dispatch({
    type: "details-ended",
    entryIds: new Set(items.map((e) => e.entryId)),
  });
}

export function useUnifiedSearch(visible: boolean, linkedQuery: string | null) {
  const queryClient = useQueryClient();
  const [state, dispatch] = React.useReducer(reducer, undefined, () => {
    const saved = readDownloaderState();
    return initialUnifiedState(queryClient, {
      draft: linkedQuery ?? saved.unifiedQuery ?? "",
      committed: (linkedQuery ?? saved.unifiedSearchKey)?.trim() || null,
      sort: saved.unifiedSort,
    });
  });

  const seqRef = React.useRef(0);
  // The current search's requests: its page and any streams still sending
  // details. Loading more leaves earlier streams open.
  const requestsRef = React.useRef(new Set<AbortController>());
  const startedRef = React.useRef(false);
  // The query whose cards came from a snapshot, until this mount searches.
  const restoredRef = React.useRef(
    state.entries.length > 0 ? state.committed : null
  );
  // The client never changes; a ref keeps `run` free of render values.
  const queryClientRef = React.useRef(queryClient);
  // A new search's page 1 arrived and is kept once it renders.
  const page1ArrivedRef = React.useRef(false);

  React.useEffect(() => {
    if (!page1ArrivedRef.current || state.status !== "idle") return;
    // Without its details a restored page would never get them.
    if (state.entries.some((e) => e.primary.detailsPending)) return;
    page1ArrivedRef.current = false;
    saveUnifiedSnapshot(queryClient, state);
  }, [queryClient, state]);

  // Persist only non-sensitive text, debounced like the native search state.
  const persistedRef = React.useRef({
    unifiedQuery: state.draft,
    unifiedSearchKey: state.committed,
    unifiedSort: state.sort,
  });
  React.useEffect(() => {
    persistedRef.current = {
      unifiedQuery: state.draft,
      unifiedSearchKey: state.committed,
      unifiedSort: state.sort,
    };
    const t = window.setTimeout(
      () => writeDownloaderState(persistedRef.current),
      300
    );
    return () => window.clearTimeout(t);
  }, [state.draft, state.committed, state.sort]);

  // Unmounting aborts the request in flight and forgets that a restored
  // query was started. React StrictMode unmounts and remounts every component
  // once in development: without the reset, the restored search was aborted
  // and never restarted, leaving the tab on its loading skeleton forever.
  // A write still debouncing lands now, so leaving right after a search
  // still comes Back to it.
  React.useEffect(
    () => () => {
      abortAll(requestsRef.current);
      startedRef.current = false;
      writeDownloaderState(persistedRef.current);
    },
    []
  );

  // Only setSort changes the sort; the ref lets `run` read it synchronously.
  const sortRef = React.useRef(state.sort);

  function run(
    body: { query?: string; cursor?: string; retry?: string },
    busy: "start" | "retry" | "more"
  ) {
    const sort = sortRef.current;
    if (busy === "start") abortAll(requestsRef.current);
    const controller = new AbortController();
    requestsRef.current.add(controller);
    const seq = ++seqRef.current;
    const query = (body.query ?? "").trim();
    const restored = restoredRef.current;
    if (busy === "start") restoredRef.current = null;
    if (busy === "start") dispatch({ type: "start", query });
    else if (busy === "retry")
      dispatch({ type: "retry", source: body.retry ?? "" });
    else dispatch({ type: "busy-more" });
    void unifiedSearch(
      busy === "start" ? { query, sort } : { ...body, sort },
      (event) => {
        if (seq === seqRef.current) dispatch(event);
      },
      controller.signal
    )
      .then(({ page, details }) => {
        if (seq !== seqRef.current) return undefined;
        if (busy === "start") page1ArrivedRef.current = true;
        dispatch({
          type: "page",
          items: page.items,
          updates: page.updates,
          cursor: page.nextCursor,
          hasMore: page.hasMore,
          loadedUniqueCount: page.loadedUniqueCount,
          totalUnique: page.totalUnique ?? null,
          providers: page.providers,
        });
        void takeDetails(page.items, details, controller.signal, dispatch).then(
          () => requestsRef.current.delete(controller)
        );
        return undefined;
      })
      .catch((e: unknown) => {
        // A newer search or reset bumps the sequence first, so only an abort
        // that nothing replaced (unmount) reaches 'cancel'.
        if (seq !== seqRef.current) return;
        // A restored page outlived its server session: search again rather
        // than strand the cards behind an error.
        if (busy !== "start" && restored && isLostSession(e)) {
          queryClientRef.current.removeQueries({
            queryKey: queryKeys.unifiedSearchSnapshot(restored, sort),
            exact: true,
          });
          run({ query: restored }, "start");
          return;
        }
        const error = classifyError(e);
        dispatch(error ? { type: "fail", error } : { type: "cancel" });
      });
  }

  // startSearch reads the draft through a ref so its identity never changes:
  // memoized search cards that receive it skip re-rendering on every keystroke.
  const draftRef = React.useRef(state.draft);
  React.useLayoutEffect(() => {
    draftRef.current = state.draft;
  }, [state.draft]);

  const startSearch = React.useCallback((query?: string) => {
    const q = (query ?? draftRef.current).trim();
    if (!q) return;
    startedRef.current = true;
    if (query !== undefined) dispatch({ type: "draft", value: query });
    run({ query: q }, "start");
  }, []);

  const loadMore = React.useCallback(() => {
    if (state.status !== "idle" || !state.cursor || !state.hasMore) return;
    run({ cursor: state.cursor }, "more");
  }, [state.status, state.cursor, state.hasMore]);
  const retrySource = React.useCallback(
    (source: string) => {
      if (state.status !== "idle" || !state.cursor) return;
      run({ cursor: state.cursor, retry: source }, "retry");
    },
    [state.status, state.cursor]
  );

  const setDraft = React.useCallback(
    (value: string) => dispatch({ type: "draft", value }),
    []
  );
  // Like a source's own sort: a new order re-runs the committed search as a
  // new session from page 1; an unsubmitted draft stays a draft.
  const setSort = React.useCallback(
    (sort: UnifiedSort) => {
      if (sort === sortRef.current) return;
      sortRef.current = sort;
      dispatch({ type: "sort", sort });
      if (!state.committed) return;
      startedRef.current = true;
      run({ query: state.committed }, "start");
    },
    [state.committed]
  );
  const reset = React.useCallback(() => {
    abortAll(requestsRef.current);
    seqRef.current += 1;
    startedRef.current = false;
    dispatch({ type: "clear" });
  }, []);

  // Restored committed query: start a fresh session the first time the tab is
  // visible — never for hidden tabs, never after a failed session.
  React.useEffect(() => {
    if (!visible || startedRef.current) return;
    if (
      !state.committed ||
      state.status !== "idle" ||
      state.entries.length > 0 ||
      state.error
    )
      return;
    startedRef.current = true;
    run({ query: state.committed }, "start");
  }, [
    visible,
    state.committed,
    state.status,
    state.entries.length,
    state.error,
  ]);

  return React.useMemo(
    () => ({
      ...state,
      setDraft,
      setSort,
      startSearch,
      loadMore,
      retrySource,
      reset,
    }),
    [state, setDraft, setSort, startSearch, loadMore, retrySource, reset]
  );
}

export type UnifiedSearchValue = ReturnType<typeof useUnifiedSearch>;
