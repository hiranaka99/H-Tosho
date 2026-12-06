import * as React from "react";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  ArrowDown,
  Folder,
  FolderOpen,
  FolderPlus,
  Inbox,
  Loader2,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import {
  FOLLOWING_INTERVAL_MINUTES,
  NOTIFICATION_MODES,
  type NotificationMode,
  storedFollowingInterval,
  type WatchedSearch,
  type WatchedSearchFolder,
} from "../../../../server/src/contracts/following";
import { api, ApiError } from "../../lib/api";
import { Button, Input, Select } from "../../components/ui";
import { ConfirmDialog } from "../../components/dialog";
import { cn } from "../../lib/utils";
import { isOneOf } from "../../../../server/src/contracts/guards";
import { queryKeys } from "../../lib/queryKeys";
import { useStableCallback } from "../../lib/useStableCallback";
import {
  editCachedFolders,
  refreshFolderFeeds,
  reorderFolders,
  showFolderRemoved,
  showNewFolder,
  writeCachedFolder,
} from "./watchCache";

export const WATCH_DRAG_TYPE = "application/x-h-tosho-watch";

function WatchFolderDropTarget({
  folderId,
  folderName,
  draggedWatch,
  disabled,
  onMove,
  children,
  content,
}: {
  folderId: number | null;
  folderName: string;
  draggedWatch: WatchedSearch | null;
  disabled: boolean;
  onMove: (watch: WatchedSearch, folderId: number | null) => void;
  children: React.ReactNode;
  content: React.ReactNode;
}) {
  const [over, setOver] = React.useState(false);
  const acceptsWatch =
    !disabled && draggedWatch !== null && draggedWatch.folderId !== folderId;
  const active = acceptsWatch && over;
  // A drag that ends anywhere leaves no folder highlighted.
  if (!draggedWatch && over) setOver(false);
  return (
    <li
      data-watch-folder-id={folderId ?? "unfiled"}
      aria-label={folderName}
      // Readiness lives in the border and a label over it, so a drag never changes folder height.
      className={cn(
        "relative rounded-lg border border-transparent px-2 py-2 sm:px-3",
        acceptsWatch && "border-dashed border-primary/50",
        active && "border-solid border-primary bg-primary/10"
      )}
      onDragOver={(event) => {
        if (
          !acceptsWatch ||
          !event.dataTransfer.types.includes(WATCH_DRAG_TYPE)
        )
          return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOver(false);
      }}
      onDrop={(event) => {
        setOver(false);
        if (
          !acceptsWatch ||
          event.dataTransfer.getData(WATCH_DRAG_TYPE) !==
            String(draggedWatch.id)
        )
          return;
        event.preventDefault();
        onMove(draggedWatch, folderId);
      }}
    >
      <div className="flex min-w-0 items-center gap-2">
        {folderId === null ? (
          <Inbox aria-hidden="true" className="h-4 w-4 shrink-0 text-muted" />
        ) : active ? (
          <FolderOpen
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-primary"
          />
        ) : (
          <Folder aria-hidden="true" className="h-4 w-4 shrink-0 text-muted" />
        )}
        <div className="min-w-0 flex-1">{children}</div>
      </div>
      {acceptsWatch && (
        <span
          className={cn(
            "pointer-events-none absolute -top-2 right-3 max-w-[calc(100%-1.5rem)] truncate rounded-full bg-surface px-1.5 text-[11px] font-medium leading-4",
            active ? "text-primary" : "text-muted"
          )}
        >
          {active ? "Release to move watch here" : "Drop here"}
        </span>
      )}
      {content}
    </li>
  );
}

const NO_WATCHES: readonly WatchedSearch[] = [];

function sameWatches(
  a: readonly WatchedSearch[],
  b: readonly WatchedSearch[]
): boolean {
  return a.length === b.length && a.every((watch, index) => watch === b[index]);
}

/**
 * Memo comparison for a folder's props: identity for each prop, except its
 * watch list, which a regrouping rebuilds and so compares watch by watch.
 */
function sameFolderProps<P extends { items: readonly WatchedSearch[] }>(
  a: P,
  b: P
): boolean {
  for (const key in a) {
    if (key === "items" ? !sameWatches(a.items, b.items) : a[key] !== b[key])
      return false;
  }
  return true;
}

const WatchFolderList = React.memo(function WatchFolderList({
  folderId,
  items,
  renderWatch,
}: {
  folderId: number | null;
  items: readonly WatchedSearch[];
  renderWatch: (watch: WatchedSearch) => React.ReactNode;
}) {
  return (
    <div
      data-watch-folder-content={folderId ?? "unfiled"}
      className="mt-1 border-l border-border pl-2 sm:ml-3 sm:pl-4"
    >
      {items.length ? (
        items.map(renderWatch)
      ) : (
        <p className="py-3 text-xs text-muted">Empty</p>
      )}
    </div>
  );
}, sameFolderProps);

interface FolderActions {
  move: (folder: WatchedSearchFolder, direction: -1 | 1) => void;
  startRename: (folder: WatchedSearchFolder) => void;
  changeEditName: (name: string) => void;
  submitRename: (folder: WatchedSearchFolder) => void;
  cancelRename: () => void;
  requestRemove: (folderId: number) => void;
}

/** One folder (or Unfiled, for `folder: null`) as a drop target with its watches. */
const WatchFolderGroup = React.memo(function WatchFolderGroup({
  folder,
  isFirst,
  isLast,
  items,
  watchesReady,
  renderWatch,
  draggedWatch,
  dropDisabled,
  onMoveWatch,
  editing,
  editName,
  pending,
  stale,
  actions,
}: {
  folder: WatchedSearchFolder | null;
  isFirst: boolean;
  isLast: boolean;
  items: readonly WatchedSearch[];
  watchesReady: boolean;
  renderWatch: (watch: WatchedSearch) => React.ReactNode;
  draggedWatch: WatchedSearch | null;
  dropDisabled: boolean;
  onMoveWatch: (watch: WatchedSearch, folderId: number | null) => void;
  editing: boolean;
  editName: string;
  pending: boolean;
  stale: boolean;
  actions: FolderActions;
}) {
  return (
    <WatchFolderDropTarget
      folderId={folder?.id ?? null}
      folderName={folder?.name ?? "Unfiled"}
      draggedWatch={draggedWatch}
      disabled={dropDisabled}
      onMove={onMoveWatch}
      content={
        watchesReady && (
          <WatchFolderList
            folderId={folder?.id ?? null}
            items={items}
            renderWatch={renderWatch}
          />
        )
      }
    >
      {folder === null ? (
        <div className="flex min-h-11 items-center gap-2">
          <h4 className="text-sm font-medium">Unfiled</h4>
          {watchesReady && (
            <span
              className="text-xs tabular-nums text-muted"
              aria-label={`${items.length} watches`}
            >
              {items.length}
            </span>
          )}
        </div>
      ) : editing ? (
        <form
          aria-label={`Rename folder ${folder.name}`}
          className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center"
          onSubmit={(event) => {
            event.preventDefault();
            actions.submitRename(folder);
          }}
        >
          <label className="min-w-0 flex-1 text-xs text-muted">
            Folder name
            <Input
              autoFocus
              className="mt-1 h-11"
              maxLength={120}
              value={editName}
              onChange={(event) => actions.changeEditName(event.target.value)}
              disabled={pending}
            />
          </label>
          <div className="flex gap-2">
            <Button
              size="sm"
              className="min-h-11"
              type="submit"
              disabled={pending || stale || !editName.trim()}
            >
              Save folder
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="min-h-11"
              type="button"
              disabled={pending}
              onClick={actions.cancelRename}
            >
              Cancel rename
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <h4 className="min-w-0 break-words font-sans text-sm font-medium">
              {folder.name}
            </h4>
            {watchesReady && (
              <span
                className="shrink-0 text-xs tabular-nums text-muted"
                aria-label={`${items.length} watches`}
              >
                {items.length}
              </span>
            )}
          </div>
          <div className="flex shrink-0 gap-1">
            <Button
              size="icon"
              variant="ghost"
              className="h-11 w-11"
              disabled={pending || stale || isFirst}
              aria-label={`Move folder ${folder.name} up`}
              onClick={() => actions.move(folder, -1)}
            >
              <ArrowUp className="h-4 w-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-11 w-11"
              disabled={pending || stale || isLast}
              aria-label={`Move folder ${folder.name} down`}
              onClick={() => actions.move(folder, 1)}
            >
              <ArrowDown className="h-4 w-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-11 w-11"
              disabled={pending}
              aria-label={`Rename folder ${folder.name}`}
              onClick={() => actions.startRename(folder)}
            >
              <Pencil className="h-4 w-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-11 w-11"
              disabled={pending}
              aria-label={`Delete folder ${folder.name}`}
              onClick={() => actions.requestRemove(folder.id)}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </WatchFolderDropTarget>
  );
}, sameFolderProps);

export function cadenceLabel(minutes: number): string {
  if (minutes === 0) return "Off";
  if (minutes < 60) return `${minutes} min`;
  return `${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`;
}

export function WatchEditor({
  watch,
  folders,
  foldersReady,
  globalInterval,
  onClose,
  onSaved,
  onRefresh,
  initialFocus = "name",
}: {
  watch: WatchedSearch;
  folders: WatchedSearchFolder[];
  foldersReady: boolean;
  globalInterval: number;
  initialFocus?: "name" | "folder";
  onClose: () => void;
  onSaved: () => void;
  onRefresh: () => Promise<unknown>;
}) {
  const qc = useQueryClient();
  const [name, setName] = React.useState(watch.displayName ?? "");
  const [folder, setFolder] = React.useState(
    watch.folderId === null ? "" : String(watch.folderId)
  );
  const [interval, setInterval] = React.useState(
    watch.intervalMinutes === null ? "" : String(watch.intervalMinutes)
  );
  const [notificationMode, setNotificationMode] =
    React.useState<NotificationMode>(watch.notificationMode);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState("");
  const [conflictRevision, setConflictRevision] = React.useState<number | null>(
    null
  );
  const stale =
    conflictRevision !== null && watch.revision === conflictRevision;
  const selectedFolderExists =
    !folder || folders.some((item) => String(item.id) === folder);
  const id = React.useId();
  const nameInvalid = name.trim().length > 120;
  async function save() {
    if (
      pending ||
      stale ||
      nameInvalid ||
      !selectedFolderExists ||
      !foldersReady
    )
      return;
    setPending(true);
    setError("");
    try {
      await api.updateWatchedSearch(watch.id, {
        expectedRevision: watch.revision,
        displayName: name.trim() || null,
        folderId: folder ? Number(folder) : null,
        intervalMinutes: interval
          ? storedFollowingInterval(Number(interval))
          : null,
        notificationMode,
      });
      await Promise.all([
        onRefresh(),
        qc.invalidateQueries({ queryKey: queryKeys.watchedGalleryFeed() }),
      ]);
      onSaved();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) {
        setConflictRevision(watch.revision);
        setError(
          "This watch changed elsewhere. Your draft is kept. Review the latest saved values below, then save again."
        );
        await onRefresh();
      } else {
        setError(failure instanceof Error ? failure.message : String(failure));
        if (failure instanceof ApiError && failure.status === 404)
          await onRefresh();
      }
    } finally {
      setPending(false);
    }
  }
  return (
    <form
      aria-label={`Edit watch ${watch.displayName ?? watch.query}`}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      className="mt-3 flex flex-col gap-3 border-t border-border pt-3"
    >
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_12rem]">
        <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
          Watch name
          <Input
            autoFocus={initialFocus === "name"}
            aria-label="Watch name"
            className="h-11"
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={pending}
            maxLength={120}
            placeholder={watch.query}
            aria-describedby={`${id}-name-hint`}
            aria-invalid={nameInvalid}
          />
          <span id={`${id}-name-hint`}>Defaults to query.</span>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
          Folder
          <Select
            autoFocus={initialFocus === "folder"}
            aria-label="Folder"
            className="h-11"
            value={folder}
            onChange={(event) => setFolder(event.target.value)}
            disabled={pending || !foldersReady}
          >
            <option value="">Unfiled</option>
            {!selectedFolderExists && (
              <option value={folder}>Folder removed — choose another</option>
            )}
            {folders.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
          Check interval
          <Select
            aria-label="Check interval"
            className="h-11"
            value={interval}
            onChange={(event) => setInterval(event.target.value)}
            disabled={pending}
          >
            <option value="">
              {globalInterval === 0
                ? "Default (off)"
                : `Default (every ${cadenceLabel(globalInterval)})`}
            </option>
            {FOLLOWING_INTERVAL_MINUTES.map((minutes) => (
              <option key={minutes} value={minutes}>
                Every {cadenceLabel(minutes)}
              </option>
            ))}
          </Select>
        </label>
      </div>
      <label className="flex flex-col gap-1 text-xs text-muted">
        Notification delivery
        <Select
          aria-label="Notification delivery"
          className="min-h-11 sm:max-w-xs"
          value={notificationMode}
          onChange={(event) => {
            const mode = event.target.value;
            if (isOneOf(NOTIFICATION_MODES, mode)) setNotificationMode(mode);
          }}
          disabled={pending}
        >
          <option value="in-app">In-app only</option>
          <option value="immediate">Immediate Discord</option>
        </Select>
      </label>
      <p className="-mt-2 text-xs text-muted">
        Discord delivery uses the webhook in{" "}
        <Link
          className="font-medium text-primary underline underline-offset-4"
          to="/settings?tab=notifications"
        >
          Settings → Notifications
        </Link>
        .
      </p>
      {globalInterval === 0 && (
        <p className="text-xs text-muted">
          Automatic checks are off for every watch while the default interval is
          Off. Change it at the bottom of this panel.
        </p>
      )}
      {error && (
        <div role="alert" className="flex flex-col gap-1 text-sm text-danger">
          <p>{error}</p>
          {conflictRevision !== null && (
            <p className="break-words text-xs text-muted">
              Latest saved: {watch.displayName ?? watch.query} ·{" "}
              {folders.find((item) => item.id === watch.folderId)?.name ??
                "Unfiled"}{" "}
              ·{" "}
              {watch.intervalMinutes === null
                ? "Default interval"
                : `Every ${cadenceLabel(watch.intervalMinutes)}`}{" "}
              · {watch.pausedAt ? "Paused" : "Active"}
            </p>
          )}
          {stale && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 self-start"
              onClick={() => void onRefresh()}
            >
              Reload latest watch
            </Button>
          )}
        </div>
      )}
      {!selectedFolderExists && (
        <p role="alert" className="text-xs text-danger">
          The selected folder no longer exists. Choose a folder or Unfiled
          before saving.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-11"
          size="sm"
          type="submit"
          disabled={
            pending ||
            stale ||
            nameInvalid ||
            !selectedFolderExists ||
            !foldersReady
          }
        >
          {pending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Save
          watch
        </Button>
        <Button
          className="min-h-11"
          size="sm"
          variant="ghost"
          type="button"
          disabled={pending}
          onClick={onClose}
        >
          Cancel edit
        </Button>
      </div>
    </form>
  );
}

export function FollowingFolders({
  folders,
  watches,
  watchesReady,
  renderWatch,
  onRefresh,
  draggedWatch,
  movePending,
  onMoveWatch,
}: {
  folders: WatchedSearchFolder[];
  onRefresh: () => Promise<unknown>;
  draggedWatch: WatchedSearch | null;
  movePending: boolean;
  onMoveWatch: (watch: WatchedSearch, folderId: number | null) => void;
  watches: WatchedSearch[];
  watchesReady: boolean;
  renderWatch: (watch: WatchedSearch) => React.ReactNode;
}) {
  const qc = useQueryClient();
  const [name, setName] = React.useState("");
  const [creating, setCreating] = React.useState(false);
  const restoreCreateFocus = React.useRef(false);
  const [editing, setEditing] = React.useState<number | null>(null);
  const [editName, setEditName] = React.useState("");
  const [removeTarget, setRemoveTarget] = React.useState<number | null>(null);
  // Folders with a change in flight. Each folder saves on its own; the ref
  // answers "is this one busy?" synchronously for back-to-back clicks.
  const [pendingFolders, setPendingFolders] = React.useState<
    ReadonlySet<number>
  >(() => new Set());
  const pendingRef = React.useRef(new Set<number>());
  // A folder shown before the server has saved it has a placeholder id below zero.
  const nextDraftId = React.useRef(-1);
  const [error, setError] = React.useState("");
  const [conflicted, setConflicted] = React.useState<{
    id: number;
    revision: number;
  } | null>(null);
  const stale =
    conflicted !== null &&
    folders.some(
      (folder) =>
        folder.id === conflicted.id && folder.revision === conflicted.revision
    );
  const target = folders.find((folder) => folder.id === removeTarget);
  const id = React.useId();
  const focusCreateTrigger = React.useCallback(
    (trigger: HTMLButtonElement | null) => {
      if (trigger && restoreCreateFocus.current) {
        restoreCreateFocus.current = false;
        trigger.focus();
      }
    },
    []
  );
  function closeCreate() {
    restoreCreateFocus.current = true;
    setCreating(false);
    setName("");
    setError("");
  }
  const groups = React.useMemo(() => {
    const next = new Map<number | null, WatchedSearch[]>(
      folders.map((folder) => [folder.id, []])
    );
    const unfiled: WatchedSearch[] = [];
    next.set(null, unfiled);
    for (const watch of watches)
      (next.get(watch.folderId) ?? unfiled).push(watch);
    return next;
  }, [folders, watches]);
  function markPending(ids: readonly number[], busy: boolean) {
    for (const folderId of ids)
      if (busy) pendingRef.current.add(folderId);
      else pendingRef.current.delete(folderId);
    setPendingFolders(new Set(pendingRef.current));
  }
  /**
   * Shows a folder change at once, then saves it. `show` applies the change
   * to the cache and returns its undo; `save` sends it and writes the reply.
   * Only the folders in `ids` wait for it; the rest stay usable.
   */
  async function change(
    ids: readonly number[],
    show: () => () => void,
    save: () => Promise<void>,
    folder?: WatchedSearchFolder
  ): Promise<boolean> {
    if (stale || ids.some((folderId) => pendingRef.current.has(folderId)))
      return false;
    markPending(ids, true);
    setError("");
    const undo = show();
    try {
      await save();
      setConflicted(null);
      return true;
    } catch (failure) {
      undo();
      if (failure instanceof ApiError && failure.status === 409) {
        if (folder) setConflicted({ id: folder.id, revision: folder.revision });
        setError(
          "A folder changed elsewhere. Drafts kept; the latest folder list has been requested. Review it and try again."
        );
        await onRefresh();
      } else {
        setError(failure instanceof Error ? failure.message : String(failure));
        if (failure instanceof ApiError && failure.status === 404)
          await onRefresh();
      }
      return false;
    } finally {
      markPending(ids, false);
    }
  }
  function create(folderName: string) {
    const draftId = nextDraftId.current--;
    closeCreate();
    void change(
      [draftId],
      () => showNewFolder(qc, draftId, folderName),
      async () =>
        writeCachedFolder(
          qc,
          await api.addWatchedSearchFolder(folderName),
          draftId
        )
    ).then((saved) => {
      // A failed create reopens the form with its name.
      if (!saved) {
        setCreating(true);
        setName(folderName);
      }
      return undefined;
    });
  }
  async function move(folder: WatchedSearchFolder, direction: -1 | 1) {
    const index = folders.findIndex((item) => item.id === folder.id);
    const neighbor = folders[index + direction];
    // A folder still being created has no place on the server yet.
    if (!neighbor || neighbor.id < 0) return;
    await change(
      [folder.id, neighbor.id],
      () =>
        editCachedFolders(qc, (current) =>
          reorderFolders(current, folder.id, index + direction)
        ),
      async () =>
        writeCachedFolder(
          qc,
          await api.updateWatchedSearchFolder(folder.id, {
            expectedRevision: folder.revision,
            position: index + direction,
          })
        ),
      folder
    );
  }
  function remove(folder: WatchedSearchFolder) {
    setRemoveTarget(null);
    void change(
      [folder.id],
      () => showFolderRemoved(qc, folder.id, watches),
      async () => {
        await api.removeWatchedSearchFolder(folder.id, folder.revision);
        void refreshFolderFeeds(qc);
      },
      folder
    );
  }
  const moveFolder = useStableCallback(
    (folder: WatchedSearchFolder, direction: -1 | 1) =>
      void move(folder, direction)
  );
  const startRename = useStableCallback((folder: WatchedSearchFolder) => {
    setEditing(folder.id);
    setEditName(folder.name);
  });
  const submitRename = useStableCallback((folder: WatchedSearchFolder) => {
    const draft = editName.trim();
    if (!draft || pendingRef.current.has(folder.id)) return;
    setEditing(null);
    void change(
      [folder.id],
      () =>
        editCachedFolders(qc, (current) =>
          current.map((item) =>
            item.id === folder.id ? { ...item, name: draft } : item
          )
        ),
      async () =>
        writeCachedFolder(
          qc,
          await api.updateWatchedSearchFolder(folder.id, {
            expectedRevision: folder.revision,
            name: draft,
          })
        ),
      folder
    ).then((saved) => {
      // A failed rename reopens the form with its draft.
      if (!saved) {
        setEditing(folder.id);
        setEditName(draft);
      }
      return undefined;
    });
  });
  const cancelRename = useStableCallback(() => setEditing(null));
  const requestRemove = useStableCallback((folderId: number) =>
    setRemoveTarget(folderId)
  );
  const folderActions = React.useMemo<FolderActions>(
    () => ({
      move: moveFolder,
      startRename,
      changeEditName: setEditName,
      submitRename,
      cancelRename,
      requestRemove,
    }),
    [moveFolder, startRename, submitRename, cancelRename, requestRemove]
  );
  return (
    <section
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-3 border-t border-border pt-4"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 id={`${id}-heading`} className="text-sm font-semibold">
          Folders
        </h3>
        {creating ? (
          <form
            id={`${id}-create`}
            aria-label="Add a watch folder"
            data-owns-escape=""
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim() && !stale) create(name.trim());
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeCreate();
              }
            }}
            className="flex w-full min-w-0 items-center gap-2 sm:w-auto sm:max-w-md"
          >
            <label htmlFor={`${id}-name`} className="sr-only">
              New folder name
            </label>
            <Input
              id={`${id}-name`}
              autoFocus
              className="h-11 min-w-0 flex-1 sm:w-56"
              placeholder="Folder name"
              maxLength={120}
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-describedby={error ? `${id}-error` : undefined}
            />
            <Button
              className="min-h-11 shrink-0"
              size="sm"
              type="submit"
              disabled={stale || !name.trim()}
            >
              Create
            </Button>
            <Button
              className="h-11 w-11 shrink-0"
              size="icon"
              variant="ghost"
              type="button"
              aria-label="Cancel new folder"
              title="Cancel"
              onClick={closeCreate}
            >
              <X aria-hidden="true" className="h-4 w-4" />
            </Button>
          </form>
        ) : (
          <Button
            ref={focusCreateTrigger}
            className="min-h-11 shrink-0"
            size="sm"
            variant="ghost"
            type="button"
            disabled={stale}
            aria-expanded={creating}
            aria-controls={`${id}-create`}
            onClick={() => {
              setError("");
              setCreating(true);
            }}
          >
            <FolderPlus aria-hidden="true" className="h-4 w-4" />
            New folder
          </Button>
        )}
      </div>
      {error && (
        <div
          id={`${id}-error`}
          role="alert"
          className="flex flex-col gap-2 text-sm text-danger"
        >
          <p>{error}</p>
          {stale && (
            <Button
              size="sm"
              variant="outline"
              className="min-h-11 self-start"
              onClick={() => void onRefresh()}
            >
              Reload folders
            </Button>
          )}
        </div>
      )}
      <ul className="flex flex-col gap-3" aria-label="Watch folders">
        {folders.map((folder, index) => (
          <WatchFolderGroup
            key={folder.id}
            folder={folder}
            isFirst={index === 0}
            isLast={index === folders.length - 1}
            items={groups.get(folder.id) ?? NO_WATCHES}
            watchesReady={watchesReady}
            renderWatch={renderWatch}
            draggedWatch={draggedWatch}
            dropDisabled={
              pendingFolders.has(folder.id) ||
              stale ||
              movePending ||
              editing === folder.id
            }
            onMoveWatch={onMoveWatch}
            editing={editing === folder.id}
            editName={editing === folder.id ? editName : ""}
            pending={pendingFolders.has(folder.id)}
            stale={stale}
            actions={folderActions}
          />
        ))}
        <WatchFolderGroup
          folder={null}
          isFirst={false}
          isLast={false}
          items={groups.get(null) ?? NO_WATCHES}
          watchesReady={watchesReady}
          renderWatch={renderWatch}
          draggedWatch={draggedWatch}
          dropDisabled={stale || movePending}
          onMoveWatch={onMoveWatch}
          editing={false}
          editName=""
          pending={false}
          stale={stale}
          actions={folderActions}
        />
      </ul>
      <ConfirmDialog
        open={removeTarget !== null}
        title="Delete watch folder?"
        description={
          target
            ? `Delete “${target.name}”? Its watches move to Unfiled. Discoveries and review history are kept.`
            : "This folder no longer exists. Close this dialog to continue."
        }
        details={
          error ? (
            <p role="alert" className="break-words text-sm text-danger">
              {error}
            </p>
          ) : undefined
        }
        confirmLabel={stale ? "Reload folders" : "Delete folder"}
        pending={false}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        onConfirm={() => {
          if (stale) void onRefresh();
          else if (target && !pendingRef.current.has(target.id)) remove(target);
          else if (!target) setRemoveTarget(null);
        }}
      />
    </section>
  );
}
