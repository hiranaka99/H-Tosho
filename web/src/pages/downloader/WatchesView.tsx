import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, Pause, Play, Trash2 } from "lucide-react";
import { ApiError } from "../../lib/api/core";
import type { DoujinSource } from "../../lib/api/doujin";
import {
  removeWatchedSearch,
  updateWatchedSearch,
  watchedSearches,
} from "../../lib/api/following";
import { saveWatchedSearchInterval, settings } from "../../lib/api/settings";
import { useListMotion } from "../../lib/listMotion";
import { QUERY_STALE_TIME, queryKeys } from "../../lib/queryKeys";
import { notifyError, toast } from "../../lib/toast";
import { useStableCallback } from "../../lib/useStableCallback";
import { errorMessage } from "../../lib/utils";
import {
  Button,
  EmptyState,
  ErrorState,
  Input,
  Select,
  Skeleton,
} from "../../components/ui";
import { ConfirmDialog } from "../../components/dialog";
import { InputGroup } from "../../components/input-group";
import { Table } from "../../components/table";
import {
  effectiveFollowingInterval,
  FOLLOWING_INTERVAL_MINUTES,
  type FollowingInterval,
  type WatchedSearch,
  type WatchedSearchPatch,
} from "../../../../server/src/contracts/following";
import { SOURCE_LABELS } from "./state";
import { cadenceLabel } from "./WatchEditor";
import { WatchRow, WatchTableHeader, type WatchRowActions } from "./WatchRow";
import { editCachedWatch, writeCachedWatch } from "./watchCache";
import { createWatchRows } from "./watchRowState";

export function WatchesSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading watched searches"
      className="flex flex-col gap-2"
    >
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-14 w-full" />
      <Skeleton className="h-14 w-full" />
      <span className="sr-only">Loading watched searches…</span>
    </div>
  );
}

function matchesFilter(watch: WatchedSearch, filter: string): boolean {
  return `${watch.displayName ?? ""} ${watch.query} ${SOURCE_LABELS[watch.source]}`
    .toLowerCase()
    .includes(filter);
}

/** Following → Watches: every saved watch in one table, with bulk actions. */
export default function WatchesView({
  onOpenSearch,
}: {
  onOpenSearch: (source: DoujinSource, query: string) => void;
}) {
  const qc = useQueryClient();
  const watchesQuery = useQuery({
    // Mutations update the listings. The Settle tracker invalidates watches
    // when a check completes, including this listing with latest finds.
    queryKey: queryKeys.watchedSearchesWithResults(),
    queryFn: watchedSearches,
    staleTime: 30_000,
  });
  const watches = watchesQuery.data;
  const settingsQuery = useQuery({
    queryKey: queryKeys.settings(),
    queryFn: settings,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const intervalMinutes =
    settingsQuery.data?.watchedSearchIntervalMinutes ?? 15;
  const [savingInterval, setSavingInterval] = React.useState(false);
  const intervalHintId = React.useId();

  const [filter, setFilter] = React.useState("");
  const needle = filter.trim().toLowerCase();
  const visible = needle
    ? watches?.filter((watch) => matchesFilter(watch, needle))
    : watches;
  const [selectedIds, setSelectedIds] = React.useState<ReadonlySet<number>>(
    () => new Set()
  );
  // Bulk actions only ever reach watches the user can see.
  const selected = (visible ?? []).filter(({ id }) => selectedIds.has(id));

  const [removeTargets, setRemoveTargets] = React.useState<WatchedSearch[]>([]);
  const [confirmingRemoval, setConfirmingRemoval] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);
  const [rows] = React.useState(createWatchRows);

  async function remove(targets: WatchedSearch[]) {
    setRemoving(true);
    try {
      const results = await Promise.allSettled(
        targets.map((watch) => removeWatchedSearch(watch.id, watch.revision))
      );
      const failures = results.flatMap((result, index) =>
        result.status === "rejected"
          ? [{ watch: targets[index], error: result.reason as unknown }]
          : []
      );
      const removed = targets.length - failures.length;
      if (removed) {
        await Promise.all([
          qc.invalidateQueries({ queryKey: queryKeys.watchedSearches() }),
          qc.invalidateQueries({ queryKey: queryKeys.watchedGalleryFeed() }),
        ]);
        toast({
          tone: "info",
          title: removed === 1 ? "Watch removed" : `${removed} watches removed`,
          description:
            "Discoveries and their watch name remain in Inbox and All finds.",
        });
      }
      if (!failures.length) {
        setConfirmingRemoval(false);
        return;
      }
      // What could not be removed stays in the dialog, to review or retry.
      const conflicted = failures.some(
        ({ error }) => error instanceof ApiError && error.status === 409
      );
      if (!conflicted) {
        setRemoveTargets(failures.map(({ watch }) => watch));
        notifyError(
          failures.length === 1
            ? "Could not remove watch"
            : `Could not remove ${failures.length} watches`
        )(failures[0].error);
        return;
      }
      const refreshed = await watchesQuery.refetch();
      const failedIds = new Set(failures.map(({ watch }) => watch.id));
      const latest = refreshed.isError
        ? []
        : (refreshed.data ?? []).filter(({ id }) => failedIds.has(id));
      if (latest.length) setRemoveTargets(latest);
      else setConfirmingRemoval(false);
      toast({
        tone: "info",
        title: "Watch changed elsewhere",
        description:
          "The latest watches have been requested. Review the watch before removing it again.",
      });
    } finally {
      setRemoving(false);
    }
  }

  /** Shows a pause or interval change at once, and rolls it back if it fails. */
  async function change(
    watch: WatchedSearch,
    patch: Pick<WatchedSearchPatch, "paused" | "intervalMinutes">
  ) {
    if (!rows.beginChange(watch.id)) return;
    let error = null;
    const pausedAt =
      patch.paused === undefined
        ? watch.pausedAt
        : patch.paused
          ? new Date().toISOString()
          : null;
    const ownInterval =
      patch.intervalMinutes === undefined
        ? watch.intervalMinutes
        : patch.intervalMinutes;
    const effectiveIntervalMinutes = effectiveFollowingInterval(
      intervalMinutes,
      pausedAt,
      ownInterval
    );
    const undo = editCachedWatch(qc, watch, {
      pausedAt,
      intervalMinutes: ownInterval,
      effectiveIntervalMinutes,
      ...(effectiveIntervalMinutes === 0 && { nextCheckAt: null }),
    });
    try {
      writeCachedWatch(
        qc,
        await updateWatchedSearch(watch.id, {
          expectedRevision: watch.revision,
          ...patch,
        })
      );
    } catch (e) {
      undo();
      error =
        e instanceof ApiError && e.status === 409
          ? "This watch changed elsewhere. The latest version has been requested; review it before trying again."
          : errorMessage(e);
      if (e instanceof ApiError && (e.status === 409 || e.status === 404))
        await watchesQuery.refetch();
    } finally {
      rows.finishChange(watch.id, error);
    }
  }
  function setSelectedPaused(paused: boolean) {
    for (const watch of selected)
      if ((watch.pausedAt !== null) !== paused) void change(watch, { paused });
  }

  async function saveInterval(minutes: number) {
    if (minutes === intervalMinutes || savingInterval) return;
    setSavingInterval(true);
    try {
      await saveWatchedSearchInterval(minutes);
      void qc.invalidateQueries({ queryKey: queryKeys.settings() });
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
      notifyError("Could not save check interval")(e);
    } finally {
      setSavingInterval(false);
    }
  }

  const openSearch = useStableCallback(onOpenSearch);
  const setPaused = useStableCallback(
    (watch: WatchedSearch, paused: boolean) => void change(watch, { paused })
  );
  const setInterval = useStableCallback(
    (watch: WatchedSearch, minutes: FollowingInterval | null) =>
      void change(watch, { intervalMinutes: minutes })
  );
  const requestRemove = useStableCallback((targets: WatchedSearch[]) => {
    setRemoveTargets(targets);
    setConfirmingRemoval(true);
  });
  const refreshWatches = useStableCallback(() => watchesQuery.refetch());
  const rowActions = React.useMemo<WatchRowActions>(
    () => ({
      openSearch,
      setPaused,
      setInterval,
      requestRemove: (watch) => requestRemove([watch]),
      select: (id, on) =>
        setSelectedIds((current) => {
          const next = new Set(current);
          if (on) next.add(id);
          else next.delete(id);
          return next;
        }),
      rows,
      refreshWatches,
    }),
    [openSearch, setPaused, setInterval, requestRemove, rows, refreshWatches]
  );

  const motionRef = useListMotion(
    (watches ?? []).map((watch) => watch.id).join(","),
    "[data-watched-search-id]",
    { context: needle }
  );
  // A saved value outside the shared list (from an older version) stays selectable.
  const intervalChoices: number[] =
    FOLLOWING_INTERVAL_MINUTES.some((minutes) => minutes === intervalMinutes) ||
    intervalMinutes === 0
      ? [0, ...FOLLOWING_INTERVAL_MINUTES]
      : [0, ...FOLLOWING_INTERVAL_MINUTES, intervalMinutes].toSorted(
          (a, b) => a - b
        );
  const [firstTarget] = removeTargets;

  return (
    <div ref={motionRef} className="@container flex min-w-0 flex-col gap-3">
      {watchesQuery.isError && (
        <ErrorState
          title="Could not load watched searches"
          description={errorMessage(watchesQuery.error)}
          onRetry={() => void watchesQuery.refetch()}
        />
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {!!watches?.length && (
          <InputGroup
            className="min-w-48 flex-1 sm:max-w-xs"
            clearLabel="Clear watch filter"
            onClear={filter ? () => setFilter("") : undefined}
          >
            <Input
              type="search"
              aria-label="Filter watches"
              placeholder="Filter watches"
              className="h-11"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </InputGroup>
        )}
        {selected.length > 0 ? (
          <div
            role="group"
            aria-label="Selected watches"
            className="flex flex-wrap items-center gap-2"
          >
            <span role="status" className="text-sm font-medium">
              {selected.length} selected
            </span>
            {selected.some((watch) => !watch.pausedAt) && (
              <Button
                size="sm"
                variant="outline"
                className="h-11"
                onClick={() => setSelectedPaused(true)}
              >
                <Pause aria-hidden="true" className="h-3.5 w-3.5" />
                Pause
              </Button>
            )}
            {selected.some((watch) => watch.pausedAt) && (
              <Button
                size="sm"
                variant="outline"
                className="h-11"
                onClick={() => setSelectedPaused(false)}
              >
                <Play aria-hidden="true" className="h-3.5 w-3.5" />
                Resume
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              className="h-11 text-danger"
              onClick={() => requestRemove(selected)}
            >
              <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
              Remove
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-11"
              onClick={() => setSelectedIds(new Set())}
            >
              Clear
            </Button>
          </div>
        ) : settingsQuery.isError ? (
          <ErrorState
            title="Could not load the check interval"
            description={errorMessage(settingsQuery.error)}
            onRetry={() => void settingsQuery.refetch()}
          />
        ) : (
          <label className="flex items-center gap-2 text-xs font-medium text-muted sm:ml-auto">
            Default interval
            <Select
              aria-label="Watched search check interval"
              aria-describedby={intervalHintId}
              value={String(intervalMinutes)}
              onChange={(e) => void saveInterval(Number(e.target.value))}
              disabled={savingInterval || !settingsQuery.data}
              className="h-11 w-48"
            >
              {intervalChoices.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes === 0
                    ? "Off (check manually)"
                    : `Every ${cadenceLabel(minutes)}`}
                </option>
              ))}
            </Select>
          </label>
        )}
      </div>
      {watchesQuery.isPending ? (
        <WatchesSkeleton />
      ) : visible?.length ? (
        <div className="overflow-hidden rounded-xl border border-border bg-surface">
          <Table aria-label="Watches" className="block">
            <WatchTableHeader
              selection={
                selected.length === 0
                  ? "none"
                  : selected.length === visible.length
                    ? "all"
                    : "some"
              }
              onSelectAll={(on) =>
                setSelectedIds(new Set(on ? visible.map(({ id }) => id) : []))
              }
            />
            {visible.map((watch) => (
              <WatchRow
                key={watch.id}
                watch={watch}
                selected={selectedIds.has(watch.id)}
                watchesError={watchesQuery.isError}
                globalInterval={intervalMinutes}
                actions={rowActions}
              />
            ))}
          </Table>
        </div>
      ) : (
        watches && (
          <EmptyState
            compact
            icon={<Eye className="h-8 w-8" />}
            title={watches.length ? "No matching watches" : "No watches yet"}
            description={
              watches.length
                ? "No watch name, query or source matches this filter."
                : "Add one above, or choose Watch on any single-source search."
            }
          />
        )
      )}
      <p id={intervalHintId} className="text-pretty text-xs text-muted">
        Watches without their own interval use the default. Setting it to Off
        stops all automatic checks.
      </p>
      <ConfirmDialog
        open={confirmingRemoval}
        title={
          removeTargets.length > 1
            ? `Remove ${removeTargets.length} watched searches?`
            : "Remove watched search?"
        }
        description={
          removeTargets.length > 1
            ? "Stop watching these searches? Existing discoveries and their watch names stay in Inbox and All finds."
            : firstTarget
              ? `Stop watching “${firstTarget.displayName ?? firstTarget.query}”? Existing discoveries and their watch name stay in Inbox and All finds.`
              : ""
        }
        details={
          removeTargets.length > 1 && (
            <ul className="list-disc pl-4">
              {removeTargets.map((watch) => (
                <li key={watch.id} className="break-words">
                  {watch.displayName ?? watch.query}
                </li>
              ))}
            </ul>
          )
        }
        confirmLabel="Remove"
        pending={removing}
        onOpenChange={(open) => {
          if (!open && !removing) setConfirmingRemoval(false);
        }}
        onConfirm={() => {
          if (removeTargets.length && !removing) void remove(removeTargets);
        }}
      />
    </div>
  );
}
