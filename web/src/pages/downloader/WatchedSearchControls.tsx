import { useDownloaderTransitions } from "./motion";
import { Cover } from "./GalleryCard";
import { GallerySearchInput } from "../../components/GallerySearchInput";
import { WatchedReveal } from "../../components/WatchedMotion";
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  GripVertical,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
  ChevronDown,
  ExternalLink,
} from "lucide-react";
import { api, ApiError, type DoujinSource } from "../../lib/api";
import { cn, eventElement, timeAgo } from "../../lib/utils";
import { toast } from "../../lib/toast";
import {
  Button,
  Badge,
  Select,
  ErrorState,
  Skeleton,
} from "../../components/ui";
import {
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "../../components/dialog";
import { PageCountPill } from "../../components/PageCountPill";
import {
  switchProviderSearch,
  type TranslationLink,
} from "../../lib/searchTranslation";

import type {
  WatchedSearch,
  WatchedSearchFolder,
} from "../../../../server/src/contracts/following";
import {
  effectiveFollowingInterval,
  FOLLOWING_INTERVAL_MINUTES,
} from "../../../../server/src/contracts/following";
import {
  watchRequestLimitWarning,
  watchWaitingForAccountNote,
} from "../../../../server/src/contracts/watchRules";
import { useWatchAccountReason } from "../../lib/useEhentaiAccount";
import {
  WatchEditor,
  FollowingFolders,
  cadenceLabel,
  WATCH_DRAG_TYPE,
} from "./FollowingOrganization";
import { DATE_TIME_FMT, TIME_SHORT_FMT } from "./FollowingCheckStatus";
import { SOURCE_LABELS } from "./state";
import { WatchableSourceOptions } from "./WatchableSourceOptions";
import { WATCHABLE_DOUJIN_SOURCES } from "../../../../server/src/contracts/doujinProviders/index";
import { isDoujinSource } from "../../../../server/src/contracts/doujin";
import { QUERY_STALE_TIME, queryKeys } from "../../lib/queryKeys";
import { useStableCallback } from "../../lib/useStableCallback";
import {
  editCachedWatch,
  moveFeedWatches,
  refreshFolderFeeds,
  writeCachedWatch,
} from "./watchCache";

export {
  FollowingCheckStatus,
  nextScheduledCheck,
  formatCheckTime,
} from "./FollowingCheckStatus";

/** Unsent add-watch draft, kept across closing and reopening the side sheet. */
let watchDraft: { source: DoujinSource; query: string } = {
  source: WATCHABLE_DOUJIN_SOURCES[0],
  query: "",
};

function AddWatchForm({ onAdded }: { onAdded: () => void }) {
  const [source, setSource] = React.useState<DoujinSource>(watchDraft.source);
  const [query, setQuery] = React.useState(watchDraft.query);
  // The side sheet unmounts when closed; an unsent watch draft survives that.
  React.useEffect(() => {
    watchDraft = { source, query };
  }, [source, query]);
  const watchTranslation = React.useRef<TranslationLink | null>(null);
  const [watchTranslationNotice, setWatchTranslationNotice] = React.useState<{
    query: string;
    issues: string[];
  } | null>(null);
  const [adding, setAdding] = React.useState(false);
  const watchQueryId = React.useId();
  const accountReasonId = React.useId();
  const requestLimitsId = React.useId();
  const accountReason = useWatchAccountReason([source])(source);
  const requestLimitWarning = watchRequestLimitWarning(source);

  function switchWatchSource(next: DoujinSource) {
    if (next === source) return;
    const translated = switchProviderSearch(
      { query, searchKey: null, sort: "default" },
      source,
      next,
      watchTranslation.current
    );
    watchTranslation.current = translated.link;
    setQuery(translated.search.query);
    setWatchTranslationNotice({
      query: translated.search.query,
      issues: translated.issues,
    });
    setSource(next);
  }

  async function add() {
    const q = query.trim();
    if (!q || adding || accountReason) return;
    setAdding(true);
    try {
      await api.addWatchedSearch(source, q);
      setQuery("");
      onAdded();
    } catch (e) {
      toast({
        tone: "danger",
        title: "Could not add watch",
        description: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setAdding(false);
    }
  }

  return (
    <>
      <form
        className="grid grid-cols-1 gap-3 sm:grid-cols-[8rem_minmax(0,1fr)_auto] sm:items-end"
        aria-label="Add a watched search"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
          Source
          <Select
            aria-label="Watched search source"
            value={source}
            onChange={(e) => {
              const chosen = e.target.value;
              if (isDoujinSource(chosen)) switchWatchSource(chosen);
            }}
            disabled={adding}
            className="h-11 sm:w-32 sm:shrink-0"
          >
            <WatchableSourceOptions />
          </Select>
        </label>
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={watchQueryId} className="text-xs text-muted">
            Query
          </label>
          <GallerySearchInput
            id={watchQueryId}
            value={query}
            onChange={setQuery}
            source={source}
            label="Watched search query"
            placeholder="Artist, tag, or search query"
            clearLabel="Clear watched search query"
            disabled={adding}
            className="h-11"
          />
        </div>
        <Button
          size="sm"
          className="h-11"
          type="submit"
          disabled={adding || !!accountReason || !query.trim()}
          aria-describedby={
            [
              requestLimitWarning && requestLimitsId,
              accountReason && accountReasonId,
            ]
              .filter(Boolean)
              .join(" ") || undefined
          }
        >
          {adding ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Plus className="h-3.5 w-3.5" />
          )}{" "}
          Add watch
        </Button>
      </form>
      {requestLimitWarning && (
        <p id={requestLimitsId} className="break-words text-sm text-muted">
          {requestLimitWarning}
        </p>
      )}
      {accountReason && (
        <p id={accountReasonId} className="break-words text-sm text-warning">
          {accountReason}
        </p>
      )}
      {watchTranslationNotice?.query === query &&
        watchTranslationNotice.issues.length > 0 && (
          <p
            role="status"
            aria-label="Watch query translation"
            className="break-words text-sm text-muted"
          >
            {watchTranslationNotice.issues.join(" ")} Review the query before
            adding the watch.
          </p>
        )}
    </>
  );
}

interface WatchRowActions {
  openSearch: (source: DoujinSource, query: string) => void;
  openEditor: (id: number, focus?: "name" | "folder") => void;
  closeEditor: () => void;
  editorSaved: (session: number) => void;
  togglePause: (watch: WatchedSearch) => void;
  requestRemove: (watch: WatchedSearch) => void;
  toggleExpanded: (id: number) => void;
  /** Starts dragging `watch` when no other change is in flight; false refuses the drag. */
  startDrag: (watch: WatchedSearch) => boolean;
  endDrag: () => void;
  registerEditButton: (
    id: number,
    button: HTMLButtonElement | null
  ) => (() => void) | undefined;
  refreshWatches: () => Promise<unknown>;
}

const NO_FOLDERS: WatchedSearchFolder[] = [];

/**
 * One saved watch in Manage watches. Memoized with row-scoped props, so a
 * drag or a change to another watch leaves it alone.
 */
const WatchRow = React.memo(function WatchRow({
  watch: w,
  editing,
  editorFocus,
  editSession,
  pending,
  anyEditing,
  foldersReady,
  watchesError,
  expanded,
  error,
  folders,
  globalInterval,
  actions,
}: {
  watch: WatchedSearch;
  editing: boolean;
  editorFocus: "name" | "folder";
  editSession: number;
  /** A change to this watch is saving; other watches stay usable. */
  pending: boolean;
  anyEditing: boolean;
  foldersReady: boolean;
  watchesError: boolean;
  expanded: boolean;
  error: string | null;
  folders: WatchedSearchFolder[];
  globalInterval: number;
  actions: WatchRowActions;
}) {
  const [dragging, setDragging] = React.useState(false);
  const canMove = !pending && !anyEditing && foldersReady && !watchesError;
  return (
    <div
      data-watched-search-id={w.id}
      aria-busy={pending}
      className={cn(
        "border-b border-border py-3 text-xs last:border-b-0",
        dragging && "opacity-60"
      )}
    >
      <div className="flex items-start gap-2">
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-11 w-11 shrink-0 cursor-grab active:cursor-grabbing pointer-coarse:hidden"
          aria-label={`Move watch ${w.displayName ?? w.query}`}
          title="Drag to a folder, or click to choose a folder"
          disabled={!canMove}
          draggable={canMove}
          onClick={() => actions.openEditor(w.id, "folder")}
          onDragStart={(event) => {
            if (!actions.startDrag(w)) {
              event.preventDefault();
              return;
            }
            event.dataTransfer.setData(WATCH_DRAG_TYPE, String(w.id));
            event.dataTransfer.effectAllowed = "move";
            setDragging(true);
          }}
          onDragEnd={() => {
            setDragging(false);
            actions.endDrag();
          }}
        >
          <GripVertical
            aria-hidden="true"
            className="pointer-events-none h-4 w-4"
          />
        </Button>
        <button
          type="button"
          onClick={() => actions.openSearch(w.source, w.query)}
          title={`Open in search tab: ${w.query}`}
          aria-label={`Search “${w.displayName ?? w.query}” on ${SOURCE_LABELS[w.source] ?? w.source}${w.displayName ? ` · Query: ${w.query}` : ""}`}
          className="flex min-h-11 min-w-0 flex-1 items-center text-left text-sm font-medium text-primary underline-offset-2 hover:underline"
        >
          <span className="break-words line-clamp-2">
            {w.displayName ?? w.query}
          </span>
        </button>
        <div
          data-watch-actions
          role="group"
          aria-label={`Actions for ${w.displayName ?? w.query}`}
          className="flex shrink-0 items-center sm:gap-1"
        >
          <Button
            ref={(button) => actions.registerEditButton(w.id, button)}
            size="icon"
            variant="ghost"
            className="h-11 w-11"
            title="Edit watch"
            aria-label={`Edit watch ${w.displayName ?? w.query}`}
            aria-expanded={editing}
            aria-controls={`watch-edit-${w.id}`}
            disabled={pending}
            onClick={() =>
              editing ? actions.closeEditor() : actions.openEditor(w.id)
            }
          >
            <Pencil aria-hidden="true" className="h-4 w-4" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-11 w-11"
            title={w.pausedAt ? "Resume watch" : "Pause watch"}
            aria-label={`${w.pausedAt ? "Resume" : "Pause"} watch ${w.displayName ?? w.query}`}
            aria-pressed={w.pausedAt !== null}
            disabled={watchesError}
            // Shown at once; a click while it saves is ignored, so focus stays put.
            onClick={() => actions.togglePause(w)}
          >
            {w.pausedAt ? (
              <Play aria-hidden="true" className="h-4 w-4" />
            ) : (
              <Pause aria-hidden="true" className="h-4 w-4" />
            )}
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-11 w-11"
            title="Remove watch"
            aria-label={`Remove watch ${w.displayName ?? w.query}`}
            disabled={pending}
            onClick={() => actions.requestRemove(w)}
          >
            <Trash2 aria-hidden="true" className="h-4 w-4" />
          </Button>
        </div>
      </div>
      <div className="ml-[3.25rem] flex min-w-0 flex-col gap-1 pointer-coarse:ml-0">
        {w.displayName && <p className="break-words text-muted">{w.query}</p>}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge tone="muted">{SOURCE_LABELS[w.source] ?? w.source}</Badge>
          {w.pausedAt && <Badge tone="warning">Paused</Badge>}
          {w.lastResults.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto h-11"
              aria-expanded={expanded}
              aria-controls={`watched-results-${w.id}`}
              aria-label={`${expanded ? "Hide" : "Show"} ${w.lastResults.length} latest finds for ${w.query}`}
              onClick={() => actions.toggleExpanded(w.id)}
            >
              {w.lastResults.length}{" "}
              {w.lastResults.length === 1 ? "find" : "finds"}
              <ChevronDown
                className={cn(
                  "h-3.5 w-3.5 transition-transform duration-150",
                  expanded && "rotate-180"
                )}
              />
            </Button>
          )}
        </div>
        <p className="text-muted">
          {w.lastCheckedAt ? (
            <>
              Checked{" "}
              <time
                dateTime={w.lastCheckedAt}
                title={DATE_TIME_FMT.format(new Date(w.lastCheckedAt))}
              >
                {timeAgo(w.lastCheckedAt)}
              </time>
            </>
          ) : (
            "Not checked yet"
          )}
          {" · "}
          {w.effectiveIntervalMinutes === 0
            ? w.pausedAt
              ? "Not checked while paused"
              : "Automatic checks off"
            : `Every ${cadenceLabel(w.effectiveIntervalMinutes)}${w.intervalMinutes === null ? " (default)" : ""}`}
          {w.nextCheckAt &&
            !w.pausedAt &&
            !w.needsAccount &&
            w.effectiveIntervalMinutes > 0 && (
              <>
                {" · next "}
                <time
                  dateTime={w.nextCheckAt}
                  title={DATE_TIME_FMT.format(new Date(w.nextCheckAt))}
                >
                  {TIME_SHORT_FMT.format(new Date(w.nextCheckAt))}
                </time>
              </>
            )}
        </p>
        {w.needsAccount && (
          <p className="break-words text-warning">
            {watchWaitingForAccountNote(w.source)}
          </p>
        )}
        {w.lastError ? (
          <p className="break-words text-warning">
            {w.lastFailedAt
              ? `Last attempt failed ${timeAgo(w.lastFailedAt)}: `
              : ""}
            {w.lastError}
          </p>
        ) : w.lastNewCount !== null && w.lastNewCount !== undefined ? (
          <p className="text-muted">
            {w.lastNewCount
              ? `${w.lastNewCount} new ${w.lastNewCount === 1 ? "find" : "finds"}`
              : "No new finds"}
          </p>
        ) : null}
      </div>
      {error !== null && (
        <p role="alert" className="mt-2 break-words text-sm text-danger">
          {error}
        </p>
      )}
      {editing && (
        <div id={`watch-edit-${w.id}`}>
          <WatchEditor
            watch={w}
            initialFocus={editorFocus}
            folders={folders}
            foldersReady={foldersReady}
            globalInterval={globalInterval}
            onClose={actions.closeEditor}
            onSaved={() => actions.editorSaved(editSession)}
            onRefresh={actions.refreshWatches}
          />
        </div>
      )}
      {w.lastResults.length > 0 && (
        <WatchedReveal id={`watched-results-${w.id}`} open={expanded} lazy>
          {() => (
            <div className="mt-2 flex flex-col gap-1.5 border-t border-border pt-2">
              {w.lastFindsAt && (
                <p className="text-muted">Found {timeAgo(w.lastFindsAt)}</p>
              )}
              {w.lastResults.map((r) => {
                const content = (
                  <>
                    <Cover
                      url={r.coverUrl}
                      title={r.title}
                      className="h-10 w-8 shrink-0 rounded"
                    />
                    <span className="min-w-0 flex-1 break-words text-left line-clamp-2">
                      {r.title}
                    </span>
                    <PageCountPill pageCount={r.pageCount} />
                    {r.url && (
                      <ExternalLink
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-muted"
                      />
                    )}
                  </>
                );
                const className =
                  "flex min-h-11 items-center gap-2 rounded px-1 text-foreground hover:bg-surface-2 hover:underline";
                return r.url ? (
                  <a
                    key={r.galleryId}
                    href={r.url}
                    target="_blank"
                    rel="noreferrer"
                    className={className}
                  >
                    {content}
                  </a>
                ) : (
                  <button
                    key={r.galleryId}
                    type="button"
                    className={className}
                    onClick={() => actions.openSearch(w.source, r.galleryId)}
                    aria-label={`Search for ${r.title} on ${SOURCE_LABELS[w.source]}`}
                  >
                    {content}
                  </button>
                );
              })}
            </div>
          )}
        </WatchedReveal>
      )}
    </div>
  );
});

export function WatchedTab({
  onOpenSearch,
}: {
  onOpenSearch: (source: DoujinSource, query: string) => void;
}) {
  const qc = useQueryClient();
  const watchesQuery = useQuery({
    // Manage watches shows each watch's latest finds.
    queryKey: queryKeys.watchedSearchesWithResults(),
    queryFn: api.watchedSearches,
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const watches = watchesQuery.data;
  const foldersQuery = useQuery({
    queryKey: queryKeys.watchedSearchFolders(),
    queryFn: api.watchedSearchFolders,
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const folders = foldersQuery.data ?? NO_FOLDERS;
  const [editingWatch, setEditingWatch] = React.useState<number | null>(null);
  const [editorFocus, setEditorFocus] = React.useState<"name" | "folder">(
    "name"
  );
  const [editSession, setEditSession] = React.useState(0);
  const editButtons = React.useRef(new Map<number, HTMLButtonElement>());
  const restoreEditFocus = React.useRef<number | null>(null);
  const [draggedWatch, setDraggedWatch] = React.useState<WatchedSearch | null>(
    null
  );
  // Watches with a change in flight. Each watch saves on its own; the ref
  // answers "is this one busy?" synchronously for back-to-back clicks.
  const [pendingWatches, setPendingWatches] = React.useState<
    ReadonlySet<number>
  >(() => new Set());
  const pendingRef = React.useRef(new Set<number>());
  const markPending = (id: number, busy: boolean) => {
    if (busy) pendingRef.current.add(id);
    else pendingRef.current.delete(id);
    setPendingWatches(new Set(pendingRef.current));
  };
  const [watchError, setWatchError] = React.useState<{
    id: number;
    message: string;
  } | null>(null);
  const openEditor = (id: number, focus: "name" | "folder" = "name") => {
    setEditSession((session) => session + 1);
    setEditorFocus(focus);
    setEditingWatch(id);
  };
  const closeEditor = () => {
    restoreEditFocus.current = editingWatch;
    setEditSession((session) => session + 1);
    setEditingWatch(null);
  };
  React.useLayoutEffect(() => {
    if (editingWatch !== null || restoreEditFocus.current === null) return;
    // A folder change can remount the row; focus its newly attached edit button.
    editButtons.current.get(restoreEditFocus.current)?.focus();
    restoreEditFocus.current = null;
  }, [editingWatch]);
  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: api.settings,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const intervalMinutes =
    settingsQuery.data?.watchedSearchIntervalMinutes ?? 15;
  const [savingInterval, setSavingInterval] = React.useState(false);
  const [removeTarget, setRemoveTarget] = React.useState<WatchedSearch | null>(
    null
  );
  const [removing, setRemoving] = React.useState(false);
  const intervalId = React.useId();
  const [expanded, setExpanded] = React.useState<Set<number>>(new Set());
  const toggleExpanded = React.useCallback((id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const onWatchAdded = React.useCallback(() => {
    void qc.invalidateQueries({ queryKey: queryKeys.watchedSearches() });
  }, [qc]);

  async function remove(target: WatchedSearch): Promise<boolean> {
    setRemoving(true);
    try {
      await api.removeWatchedSearch(target.id, target.revision);
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.watchedSearches() }),
        qc.invalidateQueries({ queryKey: queryKeys.watchedGalleryFeed() }),
      ]);
      toast({
        tone: "info",
        title: "Watch removed",
        description:
          "Discoveries and their watch name remain in Inbox and All finds.",
      });
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const refreshed = await watchesQuery.refetch();
        const latest = refreshed.data?.find((watch) => watch.id === target.id);
        if (latest && !refreshed.isError) setRemoveTarget(latest);
        else setRemoveTarget(null);
        toast({
          tone: "info",
          title: "Watch changed elsewhere",
          description:
            "The latest watches have been requested. Review the watch before removing it again.",
        });
      } else {
        toast({
          tone: "danger",
          title: "Could not remove watch",
          description: e instanceof Error ? e.message : String(e),
        });
      }
      return false;
    } finally {
      setRemoving(false);
    }
  }
  async function togglePause(watch: WatchedSearch) {
    if (pendingRef.current.has(watch.id)) return;
    markPending(watch.id, true);
    setWatchError((current) => (current?.id === watch.id ? null : current));
    const paused = watch.pausedAt === null;
    const undo = editCachedWatch(
      qc,
      watch,
      paused
        ? {
            pausedAt: new Date().toISOString(),
            effectiveIntervalMinutes: 0,
            nextCheckAt: null,
          }
        : {
            pausedAt: null,
            effectiveIntervalMinutes: effectiveFollowingInterval(
              intervalMinutes,
              null,
              watch.intervalMinutes
            ),
          }
    );
    try {
      writeCachedWatch(
        qc,
        await api.updateWatchedSearch(watch.id, {
          expectedRevision: watch.revision,
          paused,
        })
      );
    } catch (e) {
      undo();
      setWatchError({
        id: watch.id,
        message:
          e instanceof ApiError && e.status === 409
            ? "This watch changed elsewhere. The latest version has been requested; review it before trying again."
            : e instanceof Error
              ? e.message
              : String(e),
      });
      if (e instanceof ApiError && (e.status === 409 || e.status === 404))
        await watchesQuery.refetch();
    } finally {
      markPending(watch.id, false);
    }
  }
  async function moveWatch(watch: WatchedSearch, folderId: number | null) {
    setDraggedWatch(null);
    if (pendingRef.current.has(watch.id) || watch.folderId === folderId) return;
    if (folderId !== null && !folders.some((folder) => folder.id === folderId))
      return;
    markPending(watch.id, true);
    setWatchError((current) => (current?.id === watch.id ? null : current));
    const undoWatch = editCachedWatch(qc, watch, { folderId });
    const undoFeed = moveFeedWatches(qc, new Map([[watch.id, folderId]]));
    try {
      const saved = await api.updateWatchedSearch(watch.id, {
        expectedRevision: watch.revision,
        folderId,
      });
      writeCachedWatch(qc, saved);
      void refreshFolderFeeds(qc);
      toast({
        tone: "success",
        title: "Watch moved",
        description: `“${saved.displayName ?? saved.query}” moved to ${folders.find((folder) => folder.id === folderId)?.name ?? "Unfiled"}.`,
      });
    } catch (failure) {
      const message =
        failure instanceof ApiError && failure.status === 409
          ? "This watch changed elsewhere. The latest version has been requested; review it and drag again."
          : failure instanceof ApiError && failure.status === 404
            ? "The watch or folder no longer exists. The latest lists have been requested; choose another folder."
            : failure instanceof Error
              ? failure.message
              : String(failure);
      undoWatch();
      undoFeed();
      setWatchError({ id: watch.id, message });
      toast({
        tone: "danger",
        title: "Could not move watch",
        description: message,
      });
      if (
        failure instanceof ApiError &&
        (failure.status === 409 || failure.status === 404)
      ) {
        await Promise.all([watchesQuery.refetch(), foldersQuery.refetch()]);
      }
    } finally {
      markPending(watch.id, false);
    }
  }
  async function saveInterval(minutes: number) {
    if (minutes === intervalMinutes || savingInterval) return;
    setSavingInterval(true);
    try {
      await api.saveWatchedSearchInterval(minutes);
      void qc.invalidateQueries({ queryKey: ["settings"] });
      void qc.invalidateQueries({ queryKey: queryKeys.watchedSearches() });
      toast({
        tone: "success",
        title: "Default check interval updated",
        description:
          minutes === 0
            ? "Automatic checks are off. Use Check now on Following to check manually."
            : `Watches without their own interval are now checked every ${cadenceLabel(minutes)}.`,
      });
    } catch (e) {
      void settingsQuery.refetch(); // snap the select back to the server value
      toast({
        tone: "danger",
        title: "Could not save check interval",
        description: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setSavingInterval(false);
    }
  }

  const openSearch = useStableCallback(onOpenSearch);
  const editorSaved = useStableCallback((session: number) => {
    if (session === editSession) closeEditor();
  });
  const stableTogglePause = useStableCallback(
    (watch: WatchedSearch) => void togglePause(watch)
  );
  const startDrag = useStableCallback((watch: WatchedSearch) => {
    if (
      pendingRef.current.has(watch.id) ||
      editingWatch !== null ||
      !foldersQuery.isSuccess ||
      watchesQuery.isError
    )
      return false;
    setDraggedWatch(watch);
    return true;
  });
  const refreshWatches = useStableCallback(() => watchesQuery.refetch());
  const stableOpenEditor = useStableCallback(openEditor);
  const stableCloseEditor = useStableCallback(closeEditor);
  const rowActions = React.useMemo<WatchRowActions>(
    () => ({
      openSearch,
      openEditor: stableOpenEditor,
      closeEditor: stableCloseEditor,
      editorSaved,
      togglePause: stableTogglePause,
      requestRemove: setRemoveTarget,
      toggleExpanded,
      startDrag,
      endDrag: () => setDraggedWatch(null),
      registerEditButton: (id, button) => {
        if (!button) return undefined;
        editButtons.current.set(id, button);
        return () => {
          if (editButtons.current.get(id) === button)
            editButtons.current.delete(id);
        };
      },
      refreshWatches,
    }),
    [
      openSearch,
      stableOpenEditor,
      stableCloseEditor,
      editorSaved,
      stableTogglePause,
      toggleExpanded,
      startDrag,
      refreshWatches,
    ]
  );
  const foldersReady = foldersQuery.isSuccess;
  const watchesError = watchesQuery.isError;
  // Stable across a drag and across changes to other watches, so memoized
  // folders and rows only re-render for what changed.
  const renderWatch = React.useCallback(
    (w: WatchedSearch) => (
      <WatchRow
        key={w.id}
        watch={w}
        editing={editingWatch === w.id}
        editorFocus={editorFocus}
        editSession={editingWatch === w.id ? editSession : 0}
        pending={pendingWatches.has(w.id)}
        anyEditing={editingWatch !== null}
        foldersReady={foldersReady}
        watchesError={watchesError}
        expanded={expanded.has(w.id)}
        error={watchError?.id === w.id ? watchError.message : null}
        folders={editingWatch === w.id ? folders : NO_FOLDERS}
        globalInterval={intervalMinutes}
        actions={rowActions}
      />
    ),
    [
      editingWatch,
      editorFocus,
      editSession,
      pendingWatches,
      foldersReady,
      watchesError,
      expanded,
      watchError,
      folders,
      intervalMinutes,
      rowActions,
    ]
  );
  const onMoveWatch = useStableCallback(
    (watch: WatchedSearch, folderId: number | null) =>
      void moveWatch(watch, folderId)
  );

  const manageBody = () => (
    <div className="flex flex-col gap-4 pt-3">
      <AddWatchForm onAdded={onWatchAdded} />
      {foldersQuery.isError && (
        <ErrorState
          title="Could not load watch folders"
          description={foldersQuery.error.message}
          onRetry={() => void foldersQuery.refetch()}
        />
      )}
      {foldersQuery.isPending ? (
        <Skeleton className="h-20 w-full" />
      ) : (
        foldersQuery.data && (
          <FollowingFolders
            folders={folders}
            watches={watches ?? []}
            watchesReady={watches !== undefined}
            renderWatch={renderWatch}
            onRefresh={() => foldersQuery.refetch()}
            draggedWatch={draggedWatch}
            movePending={foldersQuery.isError}
            onMoveWatch={onMoveWatch}
          />
        )
      )}
      {watchesQuery.isPending ? (
        <div
          role="status"
          aria-label="Loading watched searches"
          className="flex flex-col gap-2"
        >
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
          <span className="sr-only">Loading watched searches…</span>
        </div>
      ) : !foldersQuery.data && watches && watches.length > 0 ? (
        <div className="flex flex-col border-t border-border">
          {watches.map(renderWatch)}
        </div>
      ) : (
        watches?.length === 0 && (
          <p className="text-sm text-muted">
            No watched searches yet. Add one above, or choose Watch on any
            single-source search.
          </p>
        )
      )}
    </div>
  );

  const watchMotionRef = useDownloaderTransitions(
    (watches ?? []).map((watch) => `${watch.id}:${watch.folderId}`).join(","),
    "[data-watched-search-id]"
  );
  // A saved value outside the shared list (from an older version) stays selectable.
  const intervalChoices: number[] =
    FOLLOWING_INTERVAL_MINUTES.some((minutes) => minutes === intervalMinutes) ||
    intervalMinutes === 0
      ? [0, ...FOLLOWING_INTERVAL_MINUTES]
      : [0, ...FOLLOWING_INTERVAL_MINUTES, intervalMinutes].toSorted(
          (a, b) => a - b
        );

  return (
    <div ref={watchMotionRef} className="flex flex-col gap-3">
      {watchesQuery.isError && (
        <ErrorState
          title="Could not load watched searches"
          description={
            watchesQuery.error instanceof Error
              ? watchesQuery.error.message
              : String(watchesQuery.error)
          }
          onRetry={() => void watchesQuery.refetch()}
        />
      )}
      {manageBody()}
      {/* The global default sits last: it is changed rarely and saves the moment it changes. */}
      <section
        aria-labelledby={`${intervalId}-heading`}
        className="flex flex-col gap-2 border-t border-border pt-4"
      >
        <h3 id={`${intervalId}-heading`} className="text-sm font-semibold">
          Default check interval
        </h3>
        <p id={`${intervalId}-hint`} className="text-pretty text-xs text-muted">
          Watches without their own interval are checked this often. Off stops
          all automatic checks. Changes save immediately.
        </p>
        {settingsQuery.isError ? (
          <ErrorState
            title="Could not load the check interval"
            description={
              settingsQuery.error instanceof Error
                ? settingsQuery.error.message
                : String(settingsQuery.error)
            }
            onRetry={() => void settingsQuery.refetch()}
          />
        ) : (
          <Select
            aria-label="Watched search check interval"
            aria-describedby={`${intervalId}-hint`}
            value={String(intervalMinutes)}
            onChange={(e) => void saveInterval(Number(e.target.value))}
            disabled={savingInterval || !settingsQuery.data}
            className="h-11 sm:w-48"
          >
            {intervalChoices.map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes === 0
                  ? "Off (check manually)"
                  : `Every ${cadenceLabel(minutes)}`}
              </option>
            ))}
          </Select>
        )}
      </section>
      <ConfirmDialog
        open={removeTarget !== null}
        title="Remove watched search?"
        description={
          removeTarget
            ? `Stop watching “${removeTarget.displayName ?? removeTarget.query}”? Existing discoveries and their watch name stay in Inbox and All finds.`
            : ""
        }
        confirmLabel="Remove"
        pending={removing}
        onOpenChange={(open) => {
          if (!open && !removing) setRemoveTarget(null);
        }}
        onConfirm={() => {
          if (removeTarget && !removing)
            void remove(removeTarget).then((success) => {
              if (success) setRemoveTarget(null);
              return undefined;
            });
        }}
      />
    </div>
  );
}

/** Watch management lives beside the inbox, not above it: the inbox is the payoff, this is upkeep. */
export function WatchedManagerDrawer({
  open,
  onOpenChange,
  onOpenSearch,
  returnFocusTo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenSearch: (source: DoujinSource, query: string) => void;
  returnFocusTo?: React.RefObject<HTMLElement | null>;
}) {
  const titleRef = React.useRef<HTMLHeadingElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sheet-content left-auto right-0 top-0 h-dvh max-h-dvh w-full max-w-xl translate-x-0 translate-y-0 overflow-y-auto rounded-none rounded-l-2xl border-y-0 border-r-0 p-4 sm:max-h-dvh sm:w-full"
        // Escape first closes an open suggestion list or a draft that owns it; only then the sheet.
        // Land on the title, not the first field: nothing changes until the user picks a control.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          titleRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (returnFocusTo?.current?.isConnected) {
            event.preventDefault();
            returnFocusTo.current.focus();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (
            eventElement(event.target)?.closest(
              '[role="combobox"][aria-expanded="true"], [data-owns-escape]'
            )
          )
            event.preventDefault();
        }}
      >
        <div className="flex flex-col gap-1 pb-3 pr-10">
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
            Manage watches
          </DialogTitle>
          <DialogDescription className="text-pretty">
            Add searches to follow, organize them into folders, and choose how
            often they are checked.
          </DialogDescription>
        </div>
        <WatchedTab
          onOpenSearch={(source, query) => {
            onOpenChange(false);
            onOpenSearch(source, query);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

// ---------------- Download manager tab ----------------

/**
 * The manager tab is the only consumer of live task state; subscribing here
 * (rather than at the page top) keeps SSE progress ticks from re-rendering the
 * whole page. Task-mutating actions come from the same stable actions API.
 */
