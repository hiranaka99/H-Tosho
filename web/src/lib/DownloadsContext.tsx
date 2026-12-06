import * as React from "react";
import {
  useQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
  type QueryKey,
  type UseMutationOptions,
} from "@tanstack/react-query";
import { api, type DownloadTask, type DoujinSource } from "./api";
import {
  useDownloadEvents,
  type DownloadStreamState,
} from "./useDownloadEvents";
import { toast } from "./toast";
import { useSettleTracker } from "./SettleTrackerContext";
import { useStableCallback } from "./useStableCallback";
import { downloadErrorHelp } from "./downloadErrors";
import { mergeDownloadSnapshot } from "./downloadEventBuffer";
import { type TaskControl } from "./downloadOptimistic";
import {
  createOptimisticDownloads,
  type BulkControl,
  type Optimistic,
} from "./optimisticDownloads";
import { SOURCE_LABELS } from "../pages/downloader/state";
import {
  DownloadActionsContext as ActionsCtx,
  DownloadPendingContext as PendingCtx,
  DownloadTasksContext as TasksCtx,
  GalleryPhaseContext as GalleryPhaseCtx,
} from "./appContexts";
import { queryKeys } from "./queryKeys";
import {
  downloadNeedsAttention,
  isSettled,
  movesOnItsOwn,
  type DownloadPhase,
  type SettledPhase,
} from "../../../server/src/contracts/downloads";

export interface StartDownloadInput {
  source: DoujinSource;
  galleryId: string;
  /** Canonical gallery URL; frozen as the queued task's origin. */
  url?: string;
  title?: string;
  format?: "cbz" | "folder";
  /** Merged download: shared folder name so all chapters land in one Kavita series. */
  mergeFolder?: string;
  /** Merged download: manual chapter number written to ComicInfo.Number. */
  chapter?: number;
  allowDuplicate?: boolean;
}

type StartResult = { id: number; status: string };

/** Stable surface: mutations only. Never changes after mount, so components
 * that only *start* downloads (and memoized gallery cards) don't re-render on
 * progress ticks or SSE reconnects. */
export interface DownloadActionsApi {
  startDownload: (input: StartDownloadInput) => Promise<StartResult>;
  pause: (id: number) => void;
  resume: (id: number) => void;
  cancel: (id: number) => void;
  retry: (id: number) => void;
  prioritize: (id: number) => void;
  pauseAll: () => void;
  resumeAll: () => void;
  retryFailed: () => void;
  removeTask: (id: number) => void;
  clearCompleted: () => void;
  clearCancelled: () => void;
}

/** Churny surface: the task list itself, replaced on every SSE tick / poll. */
export interface DownloadTasksApi {
  tasks: DownloadTask[];
  error: Error | null;
  /** True until the first task list arrives, so views can tell loading from empty. */
  loading: boolean;
  refetch: () => Promise<unknown>;
}

export interface DownloadsApi extends DownloadActionsApi, DownloadTasksApi {}

/** Shared by every observer of ['downloads']: a refetch runs the most recently
 * attached observer's queryFn, so per-card observers must carry one too. */
function downloadsQueryFn(qc: QueryClient) {
  return async ({ signal }: { signal: AbortSignal }) => {
    const fresh = await api.downloads({ signal });
    return mergeDownloadSnapshot(
      qc.getQueryData<DownloadTask[]>(["downloads"]),
      fresh
    );
  };
}

/** The Download Phase of a gallery's Unsettled download. */
export type GalleryDownloadPhase = Exclude<DownloadPhase, SettledPhase>;

export interface GalleryPhaseStore {
  subscribe: (key: string, listener: () => void) => () => void;
  get: (key: string) => GalleryDownloadPhase | undefined;
  markQueued: (key: string, id: number) => void;
  sync: (tasks: DownloadTask[]) => void;
}

function createGalleryPhaseStore(): GalleryPhaseStore {
  let phases = new Map<string, GalleryDownloadPhase>();
  const acceptedEnqueues = new Map<string, number>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    subscribe: (key, listener) => {
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      const entrySet = set;
      entrySet.add(listener);
      return () => {
        entrySet.delete(listener);
        if (entrySet.size === 0) listeners.delete(key);
      };
    },
    get: (key) => phases.get(key),
    markQueued: (key, id) => {
      if (phases.has(key)) return;
      acceptedEnqueues.set(key, id);
      phases.set(key, "queued");
      listeners.get(key)?.forEach((listener) => listener());
    },
    sync: (tasks) => {
      const next = new Map<string, GalleryDownloadPhase>();
      for (const task of tasks) {
        const key = `${task.source}:${task.galleryId}`;
        if (acceptedEnqueues.get(key) === task.id) acceptedEnqueues.delete(key);
        if (next.has(key)) continue;
        const phase = task.state.type;
        if (!isSettled(phase)) next.set(key, phase);
      }
      for (const key of acceptedEnqueues.keys())
        if (!next.has(key)) next.set(key, "queued");
      const changed = new Set<string>();
      for (const [key, val] of next)
        if (phases.get(key) !== val) changed.add(key);
      for (const key of phases.keys()) if (!next.has(key)) changed.add(key);
      phases = next;
      for (const key of changed)
        listeners.get(key)?.forEach((listener) => listener());
    },
  };
}

function DownloadTasksProvider({
  stream,
  onPollSync,
  children,
}: {
  stream: DownloadStreamState;
  onPollSync: (tasks: DownloadTask[]) => void;
  children: React.ReactNode;
}) {
  const qc = useQueryClient();
  const liveConnected = stream === "live";
  const queryFn = React.useMemo(() => downloadsQueryFn(qc), [qc]);

  // The SSE stream opens with a full snapshot and then folds every task change
  // into this cache, so REST is only the fallback: no initial GET while the
  // stream is connecting, and polling only while it is down.
  const downloadsQuery = useQuery({
    queryKey: ["downloads"],
    queryFn,
    enabled: stream !== "connecting",
    refetchInterval: liveConnected ? false : 5000,
  });
  const data = downloadsQuery.data;
  const tasks = React.useMemo(() => (Array.isArray(data) ? data : []), [data]);
  React.useEffect(() => {
    if (!liveConnected && Array.isArray(data)) onPollSync(tasks);
  }, [liveConnected, data, tasks, onPollSync]);
  const tasksValue = React.useMemo<DownloadTasksApi>(
    () => ({
      error:
        downloadsQuery.error instanceof Error ? downloadsQuery.error : null,
      loading: downloadsQuery.isPending,
      refetch: downloadsQuery.refetch,
      tasks,
    }),
    [
      tasks,
      downloadsQuery.error,
      downloadsQuery.isPending,
      downloadsQuery.refetch,
    ]
  );
  return <TasksCtx.Provider value={tasksValue}>{children}</TasksCtx.Provider>;
}

const mutationError = (title: string) => (error: unknown) =>
  toast({
    tone: "danger",
    title,
    description: error instanceof Error ? error.message : String(error),
  });

type ControlVars = { id: number; control: TaskControl };
type BulkVars = { ids: number[] };

/**
 * App-wide download state. Lifts the downloads query + SSE subscription out of
 * the Downloader page so progress is live on every screen, and surfaces
 * completion/failure toasts as downloads settle.
 *
 * The context surfaces are split on update frequency: actions and each
 * gallery's Download Phase only update on phase changes, while live tasks live in
 * `DownloadTasksProvider` so progress ticks never re-render `DownloadsProvider`
 * or unrelated gallery grids.
 *
 * Every queue and history control is optimistic (see `createOptimisticDownloads`):
 * its result shows on the next frame and is undone, with the error, if the
 * server refuses.
 */
export function DownloadsProvider({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const [phaseStore] = React.useState(createGalleryPhaseStore);
  const [optimistic] = React.useState(() =>
    createOptimisticDownloads(qc, phaseStore.sync)
  );

  // Keep each gallery's Download Phase synced, and toast the downloads that settled.
  // The Settle tracker refreshes whatever a settled download made stale.
  const settleTracker = useSettleTracker();
  const handleStateChange = React.useCallback(
    (tasks: DownloadTask[]) => {
      phaseStore.sync(tasks);
      // A control the server may still refuse has not settled anything yet.
      const observed = optimistic.serverView(tasks);
      for (const { task, outcome } of settleTracker.observeDownloads(
        observed
      )) {
        const title = task.title ?? `Gallery ${task.galleryId}`;
        if (outcome === "completed") {
          toast({
            tone: "success",
            title: "Download complete",
            description: title,
          });
        } else if (outcome === "failed") {
          // A cancel is the user's own choice: no failure toast.
          toast({
            tone: "danger",
            title: "Download failed",
            description: task.errorMessage
              ? `${title}: ${downloadErrorHelp(task.errorMessage, task.errorCode, SOURCE_LABELS[task.source]).message}`
              : title,
          });
        }
      }
    },
    [phaseStore, settleTracker, optimistic]
  );

  const stream = useDownloadEvents(handleStateChange, optimistic.handleRemoved);
  const liveConnected = stream === "live";
  // Every queue mutation is broadcast on the stream, so refetching after one
  // is only needed while the stream is down. Stable callbacks keep the
  // mutation callbacks stable across reconnects.
  const refetchOffline = useStableCallback(
    (...keys: QueryKey[]): Promise<unknown> =>
      liveConnected
        ? Promise.resolve()
        : Promise.all(
            [["downloads"], ...keys].map((queryKey) =>
              qc.invalidateQueries({ queryKey })
            )
          )
  );
  const accepted = useStableCallback((shown: Optimistic | undefined) =>
    optimistic.accepted(shown, liveConnected)
  );
  const historyKeys = [
    queryKeys.downloadsCompleted(),
    queryKeys.downloadsHistory(),
  ];

  const start = useMutation({
    mutationFn: (input: StartDownloadInput) => api.startDownload(input),
    onSuccess: ({ id }, { source, galleryId }) => {
      // SSE may have already delivered this download, including a Settled phase.
      const tasks = qc.getQueryData<DownloadTask[]>(["downloads"]);
      if (!tasks?.some((task) => task.id === id))
        phaseStore.markQueued(`${source}:${galleryId}`, id);
      void refetchOffline();
    },
  });

  const control = useMutation({
    mutationFn: ({ id, control: op }: ControlVars) =>
      op === "prioritize"
        ? api.prioritizeDownload(id)
        : api.downloadAction(id, op),
    onMutate: ({ id, control: op }) => optimistic.showControl(id, op),
    onSuccess: (_result, { control: op }) =>
      // Download again takes a gallery out of the completed history.
      op === "retry" ? refetchOffline(...historyKeys) : refetchOffline(),
    onError: (error, { control: op }, shown) => {
      optimistic.rollBack(shown);
      mutationError(
        op === "prioritize"
          ? "Could not prioritize download"
          : "Download action failed"
      )(error);
    },
    onSettled: (_result, _error, { id }) => optimistic.finish([id]),
  });

  const bulkMutation = <T,>(
    bulk: BulkControl,
    request: () => Promise<T>,
    errorTitle: string,
    onDone: (result: T) => void
  ): UseMutationOptions<T, Error, BulkVars, Optimistic> => ({
    mutationFn: () => request(),
    onMutate: ({ ids }) => optimistic.showBulk(bulk, ids),
    onSuccess: (result, _vars, shown) => {
      accepted(shown);
      onDone(result);
    },
    onError: (error, _vars, shown) => {
      optimistic.rollBack(shown);
      mutationError(errorTitle)(error);
    },
    onSettled: (_result, _error, { ids }) => optimistic.finish(ids),
  });
  const refetchQueue = () => void refetchOffline();

  const pauseAll = useMutation(
    bulkMutation(
      "pauseAll",
      api.pauseAllDownloads,
      "Could not pause downloads",
      refetchQueue
    )
  );
  const resumeAll = useMutation(
    bulkMutation(
      "resumeAll",
      api.resumeAllDownloads,
      "Could not resume downloads",
      refetchQueue
    )
  );
  const retryFailed = useMutation(
    bulkMutation(
      "retryFailed",
      api.retryFailedDownloads,
      "Could not retry failed downloads",
      refetchQueue
    )
  );
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteDownload(id),
    onMutate: (id) => optimistic.showRemove(id),
    onSuccess: (_result, _id, shown) => {
      accepted(shown);
      void refetchOffline(...historyKeys);
      toast({
        tone: "info",
        title: "Removed from download history",
        description: "The downloaded files were not touched.",
      });
    },
    onError: (error, _id, shown) => {
      optimistic.rollBack(shown);
      mutationError("Could not remove download")(error);
    },
    onSettled: (_result, _error, id) => optimistic.finish([id]),
  });
  const clear = useMutation(
    bulkMutation(
      "clearCompleted",
      api.clearCompletedDownloads,
      "Could not clear completed downloads",
      ({ removed }) => {
        void refetchOffline(...historyKeys);
        toast({
          tone: "info",
          title:
            removed === 1
              ? "Cleared 1 completed download"
              : `Cleared ${removed} completed downloads`,
          description: "The downloaded files were not touched.",
        });
      }
    )
  );
  const clearCancelled = useMutation(
    bulkMutation(
      "clearCancelled",
      api.clearCancelledDownloads,
      "Could not clear cancelled downloads",
      ({ removed }) => {
        void refetchOffline();
        toast({
          tone: "info",
          title:
            removed === 1
              ? "Cleared 1 cancelled download"
              : `Cleared ${removed} cancelled downloads`,
          description: "Saved partial pages were removed.",
        });
      }
    )
  );

  // mutate/mutateAsync are stable references, so this value never changes.
  const { mutateAsync: startMutate } = start;
  const { mutate: controlMutate } = control;
  const { mutate: pauseAllMutate } = pauseAll;
  const { mutate: resumeAllMutate } = resumeAll;
  const { mutate: retryFailedMutate } = retryFailed;
  const { mutate: removeMutate } = remove;
  const { mutate: clearMutate } = clear;
  const { mutate: clearCancelledMutate } = clearCancelled;
  const actionsValue = React.useMemo<DownloadActionsApi>(() => {
    // Claimed synchronously, so a second click before the first request
    // starts is refused too.
    const one = (id: number, op: TaskControl) => {
      if (optimistic.claim(id)) controlMutate({ id, control: op });
    };
    const bulk = (kind: BulkControl, mutate: (vars: BulkVars) => void) => {
      const ids = optimistic.claimBulk(kind);
      if (ids) mutate({ ids });
    };
    return {
      startDownload: (input) => startMutate(input),
      pause: (id) => one(id, "pause"),
      resume: (id) => one(id, "resume"),
      cancel: (id) => one(id, "cancel"),
      retry: (id) => one(id, "retry"),
      prioritize: (id) => one(id, "prioritize"),
      pauseAll: () => bulk("pauseAll", pauseAllMutate),
      resumeAll: () => bulk("resumeAll", resumeAllMutate),
      retryFailed: () => bulk("retryFailed", retryFailedMutate),
      removeTask: (id) => {
        if (optimistic.claim(id)) removeMutate(id);
      },
      clearCompleted: () => bulk("clearCompleted", clearMutate),
      clearCancelled: () => bulk("clearCancelled", clearCancelledMutate),
    };
  }, [
    optimistic,
    startMutate,
    controlMutate,
    pauseAllMutate,
    resumeAllMutate,
    retryFailedMutate,
    removeMutate,
    clearMutate,
    clearCancelledMutate,
  ]);

  return (
    <GalleryPhaseCtx.Provider value={phaseStore}>
      <PendingCtx.Provider value={optimistic.pending}>
        <ActionsCtx.Provider value={actionsValue}>
          <DownloadTasksProvider stream={stream} onPollSync={handleStateChange}>
            {children}
          </DownloadTasksProvider>
        </ActionsCtx.Provider>
      </PendingCtx.Provider>
    </GalleryPhaseCtx.Provider>
  );
}

/** Stable actions + connection state — safe to use in components that must not
 * re-render on every download progress tick. */
export function useDownloadActions(): DownloadActionsApi {
  const ctx = React.useContext(ActionsCtx);
  if (!ctx)
    throw new Error(
      "useDownloadActions must be used within a DownloadsProvider"
    );
  return ctx;
}

/** Live task list — changes on every SSE tick / poll. Use where progress is
 * actually displayed. */
export function useDownloadTasks(): DownloadTasksApi {
  const ctx = React.useContext(TasksCtx);
  if (!ctx)
    throw new Error("useDownloadTasks must be used within a DownloadsProvider");
  return ctx;
}

/** Everything at once — for components that display task state (sidebar queue,
 * download manager). */
export function useDownloads(): DownloadsApi {
  return { ...useDownloadActions(), ...useDownloadTasks() };
}

/** Whether a control on download `id` is waiting for the server: it takes no other until then. */
export function useDownloadControlPending(id: number): boolean {
  const store = React.useContext(PendingCtx);
  const subscribe = React.useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : () => {}),
    [store]
  );
  const getSnapshot = React.useCallback(
    () => store?.isPending(id) ?? false,
    [store, id]
  );
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** O(1) Download Phase subscription: gallery cards never re-render on byte/speed SSE ticks. */
export function useGalleryDownloadPhase(
  source: DoujinSource,
  galleryId: string
): GalleryDownloadPhase | undefined {
  const store = React.useContext(GalleryPhaseCtx);
  const key = `${source}:${galleryId}`;
  const subscribe = React.useCallback(
    (listener: () => void) =>
      store ? store.subscribe(key, listener) : () => {},
    [store, key]
  );
  const getSnapshot = React.useCallback(() => store?.get(key), [store, key]);
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Observe only this gallery; unrelated SSE ticks retain the selected task reference. */
export function useGalleryDownloadTask(
  source: DoujinSource,
  galleryId: string
): DownloadTask | undefined {
  const select = React.useCallback(
    (tasks: DownloadTask[]) =>
      tasks.find(
        (task) =>
          task.source === source &&
          task.galleryId === galleryId &&
          !isSettled(task.state.type)
      ),
    [source, galleryId]
  );
  const qc = useQueryClient();
  const queryFn = React.useMemo(() => downloadsQueryFn(qc), [qc]);
  return useQuery({ queryKey: ["downloads"], queryFn, enabled: false, select })
    .data;
}

/**
 * Targeted read of the task list: the component re-renders only when the
 * selected value changes (react-query structurally shares `select` output),
 * not on every progress tick. Keep `select` referentially stable
 * (module-level or useCallback). Returns undefined until the first list arrives.
 */
export function useDownloadsSelector<T>(
  select: (tasks: DownloadTask[]) => T
): T | undefined {
  return useDownloadsQuery(select).data;
}

/** A selected view with the query's loading, error and retry state. */
export function useDownloadsQuery<T>(select: (tasks: DownloadTask[]) => T) {
  const qc = useQueryClient();
  const queryFn = React.useMemo(() => downloadsQueryFn(qc), [qc]);
  return useQuery({ queryKey: ["downloads"], queryFn, enabled: false, select });
}

const selectDownloadSummary = (tasks: DownloadTask[]) => ({
  inProgress: tasks.filter((task) => movesOnItsOwn(task.state.type)).length,
  failed: tasks.filter((task) => downloadNeedsAttention(task.state.type))
    .length,
});

/** Two counts for tab labels; the selected numbers are stable, so progress ticks never re-render. */
export function useDownloadSummary(): { inProgress: number; failed: number } {
  return (
    useDownloadsSelector(selectDownloadSummary) ?? { inProgress: 0, failed: 0 }
  );
}
