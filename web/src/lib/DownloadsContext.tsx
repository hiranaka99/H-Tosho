import * as React from "react";
import { useAuth } from "./AuthContext";
import {
  useQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import type { DoujinSource } from "./api/doujin";
import {
  clearCancelledDownloads,
  clearCompletedDownloads,
  deleteDownload,
  downloadAction,
  downloads,
  pauseAllDownloads,
  prioritizeDownload,
  resumeAllDownloads,
  retryFailedDownloads,
  startDownload,
  type DownloadTask,
} from "./api/downloads";
import {
  useDownloadEvents,
  type DownloadStreamState,
} from "./useDownloadEvents";
import { toast, notifyError } from "./toast";
import { useSettleTracker } from "./SettleTrackerContext";
import { useStableCallback } from "./useStableCallback";
import { downloadErrorHelp } from "./downloadErrors";
import { mergeDownloadSnapshot } from "./downloadEventBuffer";
import { type DownloadControl } from "./downloadControlResults";
import {
  createOptimisticDownloads,
  type BulkControl,
  type Optimistic,
} from "./optimisticDownloadCache";
import { SOURCE_LABELS } from "../pages/downloader/state";
import {
  DownloadActionsContext as ActionsCtx,
  DownloadPendingContext as PendingCtx,
  GalleryPhaseContext as GalleryPhaseCtx,
} from "./appContexts";
import { queryKeys } from "./queryKeys";
import {
  downloadNeedsAttention,
  isSettled,
  movesOnItsOwn,
} from "../../../server/src/contracts/downloads";
import {
  createGalleryPhaseStore,
  type GalleryDownloadPhase,
} from "./galleryPhaseStore";
import { countOf } from "../../../server/src/contracts/counts";
import type {
  BulkDownloadActionReply,
  ClearDownloadsReply,
} from "../../../server/src/contracts/replies";

export interface StartDownloadInput {
  source: DoujinSource;
  galleryId: string;
  /** Canonical gallery URL; frozen as the queued task's origin. */
  url?: string;
  title?: string;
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

/** Shared by every observer of ['downloads']: a refetch runs the most recently
 * attached observer's queryFn, so per-card observers must carry one too. */
async function downloadsQueryFn({
  client,
  signal,
}: {
  client: QueryClient;
  signal: AbortSignal;
}) {
  const fresh = await downloads({ signal });
  return mergeDownloadSnapshot(
    client.getQueryData<DownloadTask[]>(["downloads"]),
    fresh
  );
}

/** Polls the task list while the stream is down. */
function DownloadPolling({
  stream,
  onPollSync,
}: {
  stream: DownloadStreamState;
  onPollSync: (tasks: DownloadTask[]) => void;
}) {
  const liveConnected = stream === "live";

  // The SSE stream opens with a full snapshot and then folds every task change
  // into this cache, so REST is only the fallback: no initial GET while the
  // stream is connecting, and polling only while it is down.
  const { data } = useQuery({
    queryKey: ["downloads"],
    queryFn: downloadsQueryFn,
    enabled: stream !== "disabled" && stream !== "connecting",
    ...(liveConnected && { staleTime: Infinity, refetchOnReconnect: false }),
    refetchInterval: liveConnected ? false : 5000,
  });
  React.useEffect(() => {
    if (stream !== "disabled" && !liveConnected && data) onPollSync(data);
  }, [stream, liveConnected, data, onPollSync]);
  return null;
}

type ControlVars = { id: number; control: DownloadControl };
type BulkVars = { kind: BulkControl; ids: number[] };

const BULK: Record<
  BulkControl,
  {
    request: () => Promise<BulkDownloadActionReply | ClearDownloadsReply>;
    errorTitle: string;
  }
> = {
  pauseAll: {
    request: pauseAllDownloads,
    errorTitle: "Could not pause downloads",
  },
  resumeAll: {
    request: resumeAllDownloads,
    errorTitle: "Could not resume downloads",
  },
  retryFailed: {
    request: retryFailedDownloads,
    errorTitle: "Could not retry failed downloads",
  },
  clearCompleted: {
    request: clearCompletedDownloads,
    errorTitle: "Could not clear completed downloads",
  },
  clearCancelled: {
    request: clearCancelledDownloads,
    errorTitle: "Could not clear cancelled downloads",
  },
};

/**
 * App-wide download state. Lifts the downloads query + SSE subscription out of
 * the Downloader page so progress is live on every screen, and surfaces
 * completion/failure toasts as downloads settle.
 *
 * The context surfaces are split on update frequency: actions and each
 * gallery's Download Phase only update on phase changes, while live tasks are
 * read through `useDownloadsSelector`, so progress ticks never re-render
 * `DownloadsProvider` or unrelated gallery grids.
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

  const enabled = useAuth().doujinFeatures === "on";
  const stream = useDownloadEvents(
    handleStateChange,
    optimistic.handleRemoved,
    enabled
  );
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
  // A frame that arrived while a control was in flight was hidden from Settle
  // tracking (it saw the download as before the control): show it the list now.
  const finish = (ids: readonly number[]) => {
    if (optimistic.finish(ids))
      handleStateChange(qc.getQueryData<DownloadTask[]>(["downloads"]) ?? []);
  };
  const historyKeys = [
    queryKeys.downloadsCompleted(),
    queryKeys.downloadsHistory(),
  ];

  const start = useMutation({
    mutationFn: (input: StartDownloadInput) => startDownload(input),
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
      op === "prioritize" ? prioritizeDownload(id) : downloadAction(id, op),
    onMutate: ({ id, control: op }) => optimistic.showControl(id, op),
    onSuccess: (_result, { control: op }) =>
      // Download again takes a gallery out of the completed history.
      op === "retry" ? refetchOffline(...historyKeys) : refetchOffline(),
    onError: (error, { control: op }, shown) => {
      optimistic.rollBack(shown);
      notifyError(
        op === "prioritize"
          ? "Could not prioritize download"
          : "Download action failed"
      )(error);
    },
    onSettled: (_result, _error, { id }) => finish([id]),
  });

  const bulk = useMutation({
    mutationFn: ({ kind }: BulkVars) => BULK[kind].request(),
    onMutate: ({ kind, ids }) => optimistic.showBulk(kind, ids),
    onSuccess: (result, { kind }, shown) => {
      accepted(shown);
      if ("ids" in result) {
        // The server skips downloads that are stopping or busy and names the
        // ones it changed; nothing else will ever correct the rest.
        optimistic.keepChanged(shown, result.ids);
        void refetchOffline();
        return;
      }
      const completed = kind === "clearCompleted";
      void refetchOffline(...(completed ? historyKeys : []));
      const what = completed ? "completed download" : "cancelled download";
      toast({
        tone: "info",
        title: `Cleared ${countOf(result.removed, what, `${what}s`)}`,
        description: completed
          ? "The downloaded files were not touched."
          : "Saved partial pages were removed.",
      });
    },
    onError: (error, { kind }, shown) => {
      optimistic.rollBack(shown);
      notifyError(BULK[kind].errorTitle)(error);
    },
    onSettled: (_result, _error, { ids }) => finish(ids),
  });
  const remove = useMutation({
    mutationFn: (id: number) => deleteDownload(id),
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
      notifyError("Could not remove download")(error);
    },
    onSettled: (_result, _error, id) => finish([id]),
  });
  // mutate/mutateAsync are stable references, so this value never changes.
  const { mutateAsync: startMutate } = start;
  const { mutate: controlMutate } = control;
  const { mutate: bulkMutate } = bulk;
  const { mutate: removeMutate } = remove;
  const actionsValue = React.useMemo<DownloadActionsApi>(() => {
    // Claimed synchronously, so a second click before the first request
    // starts is refused too.
    const one = (id: number, op: DownloadControl) => {
      if (optimistic.claim(id)) controlMutate({ id, control: op });
    };
    const all = (kind: BulkControl) => {
      const ids = optimistic.claimBulk(kind);
      if (ids) bulkMutate({ kind, ids });
    };
    return {
      startDownload: (input) => startMutate(input),
      pause: (id) => one(id, "pause"),
      resume: (id) => one(id, "resume"),
      cancel: (id) => one(id, "cancel"),
      retry: (id) => one(id, "retry"),
      prioritize: (id) => one(id, "prioritize"),
      pauseAll: () => all("pauseAll"),
      resumeAll: () => all("resumeAll"),
      retryFailed: () => all("retryFailed"),
      removeTask: (id) => {
        if (optimistic.claim(id)) removeMutate(id);
      },
      clearCompleted: () => all("clearCompleted"),
      clearCancelled: () => all("clearCancelled"),
    };
  }, [optimistic, startMutate, controlMutate, bulkMutate, removeMutate]);

  return (
    <GalleryPhaseCtx.Provider value={phaseStore}>
      <PendingCtx.Provider value={optimistic.pending}>
        <ActionsCtx.Provider value={actionsValue}>
          <DownloadPolling stream={stream} onPollSync={handleStateChange} />
          {children}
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
  return useDownloadsSelector(select);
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
  return useQuery({
    queryKey: ["downloads"],
    queryFn: downloadsQueryFn,
    enabled: false,
    select,
  });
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
