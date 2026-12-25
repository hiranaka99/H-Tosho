import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LockKeyhole, RotateCcw } from "lucide-react";
import type {
  MergeProtectionRequest,
  MergeProtectionSeries,
} from "../../../server/src/contracts/mergeProtection";
import { saveFieldPolicy } from "../lib/api/fieldPolicy";
import { mergeProtectionPreview } from "../lib/api/mergeProtection";
import { queryKeys } from "../lib/queryKeys";
import { Button, Spinner } from "./ui";

/**
 * Checks which locked fields a merge affects. The merge can be queued once the
 * check for the current inputs passes; `review` shows only what the user needs
 * to know: locks, warnings, a blocked title, or a failed check.
 */
export function useMergeProtectionReview(
  request: MergeProtectionRequest,
  enabled: boolean
) {
  const qc = useQueryClient();
  const requestKey = React.useMemo(() => JSON.stringify(request), [request]);
  const [debouncedKey, setDebouncedKey] = React.useState(requestKey);
  const wasEnabled = React.useRef(enabled);
  React.useEffect(() => {
    if (!enabled) {
      wasEnabled.current = false;
      return undefined;
    }
    if (!wasEnabled.current) {
      wasEnabled.current = true;
      setDebouncedKey(requestKey);
      return undefined;
    }
    if (debouncedKey === requestKey) return undefined;
    const timer = window.setTimeout(() => setDebouncedKey(requestKey), 250);
    return () => window.clearTimeout(timer);
  }, [requestKey, debouncedKey, enabled]);
  // The queue-time check's failure, for the inputs it checked.
  const [failedCheck, setFailedCheck] = React.useState<{
    requestKey: string;
    message: string;
  } | null>(null);
  const reviewError =
    failedCheck?.requestKey === requestKey ? failedCheck.message : null;
  // Detach from obsolete previews immediately, even during the debounce
  // or while a new target's archives are still being inspected.
  const isDebouncing = enabled && debouncedKey !== requestKey;
  const active = enabled && !isDebouncing;
  const queryKey = ["merge-protection", active ? requestKey : null] as const;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => mergeProtectionPreview(request, signal),
    enabled: active,
    retry: false,
    staleTime: 0,
  });
  const evidence = React.useMemo(
    () => (query.data ? JSON.stringify(query.data) : ""),
    [query.data]
  );
  const unlock = useMutation({
    mutationFn: async ({
      seriesId,
      lockedFields,
      revision,
    }: MergeProtectionSeries) => {
      const saved = await saveFieldPolicy(seriesId, {
        lockedFields: lockedFields.filter((field) => field !== "title"),
        expectedRevision: revision,
      });
      const policyKey = queryKeys.fieldPolicy(seriesId);
      await qc.cancelQueries({ queryKey: policyKey, exact: true });
      qc.setQueryData(policyKey, saved);
      // The target may have changed during the save. Only refresh live reviews.
      await qc.refetchQueries({
        queryKey: ["merge-protection"],
        type: "active",
      });
    },
  });
  const ready =
    active &&
    query.isSuccess &&
    !query.isFetching &&
    query.data.canQueue &&
    !unlock.isPending;
  const ensureCurrent = async () => {
    if (!ready)
      throw new Error("Wait for the merge protection check to finish.");
    try {
      const current = await mergeProtectionPreview(request);
      if (!current.canQueue || JSON.stringify(current) !== evidence) {
        await qc.cancelQueries({ queryKey, exact: true });
        qc.setQueryData(queryKey, current);
        throw new Error(
          "Merge protection changed since it was checked. Look it over, then queue again."
        );
      }
      setFailedCheck(null);
    } catch (error) {
      setFailedCheck({
        requestKey,
        message:
          error instanceof Error
            ? error.message
            : "Could not refresh protection. Retry before queueing.",
      });
      throw error;
    }
  };
  const relevant =
    !!query.data &&
    (!query.data.canQueue ||
      query.data.warnings.length > 0 ||
      query.data.inheritedFields.length > 0 ||
      query.data.series.some((series) => series.lockedFields.length > 0));
  const checking = isDebouncing || query.isFetching;
  const status = (
    <p role="status" className="flex items-center gap-2 text-sm text-muted">
      <Spinner /> Checking current series and archive protection…
    </p>
  );
  const needsReview = query.isError || relevant || reviewError !== null;
  const review = !enabled ? null : !needsReview ? (
    checking && status
  ) : (
    <section
      className="space-y-3 border-t border-border pt-4"
      aria-label="Merge protection review"
    >
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <LockKeyhole className="h-4 w-4 text-primary" aria-hidden="true" />{" "}
        Merge protection
      </h3>
      {checking ? (
        status
      ) : query.isError ? (
        <p role="alert" className="break-words text-sm text-danger">
          {query.error instanceof Error
            ? query.error.message
            : "Could not check protection. Retry before queueing."}
        </p>
      ) : (
        relevant && (
          <>
            {!query.data.series.length && (
              <p className="text-xs text-muted">
                No indexed series policy covers these archives or this new
                target yet.
              </p>
            )}
            <ul className="space-y-2 text-xs">
              {query.data.series.map((series) => (
                <li key={series.seriesId} className="space-y-1">
                  <p className="break-words font-medium">
                    {series.name}{" "}
                    <span className="font-normal text-muted">
                      · {series.role} · revision {series.revision}
                    </span>
                  </p>
                  <p className="break-words text-muted">
                    Protected fields:{" "}
                    {series.lockedFields.length
                      ? series.lockedFields.join(", ")
                      : "none"}
                    .{" "}
                    {series.titleChange
                      ? "ComicInfo.Series or Kavita title will change."
                      : "Title grouping stays unchanged."}
                  </p>
                  {series.titleChange &&
                    series.lockedFields.includes("title") && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="min-h-11"
                        disabled={unlock.isPending}
                        onClick={() => unlock.mutate(series)}
                      >
                        Unlock title for {series.name}
                      </Button>
                    )}
                </li>
              ))}
            </ul>
            <p className="break-words text-xs text-muted">
              The verified merged series inherits:{" "}
              {query.data.inheritedFields.length
                ? query.data.inheritedFields.join(", ")
                : "no protected fields"}
              . Existing target protection is retained.
            </p>
            {query.data.warnings.map((warning) => (
              <p key={warning} className="break-words text-xs text-warning">
                {warning}
              </p>
            ))}
            <p className="text-xs text-muted">
              Source metadata history is not a whole-merge undo: it cannot
              reverse moves, downloads, or regrouping.
            </p>
            <p className="text-xs text-muted">
              Protection is based on indexed series. New downloads and
              unassociated archives have no source policy until indexed.
            </p>
          </>
        )
      )}
      {unlock.isError && (
        <p role="alert" className="break-words text-sm text-danger">
          {unlock.error instanceof Error
            ? unlock.error.message
            : "Could not unlock. Refresh and try again."}
        </p>
      )}
      {reviewError && (
        <p role="alert" className="break-words text-sm text-danger">
          {reviewError}
        </p>
      )}
      <Button
        variant="outline"
        size="sm"
        className="min-h-11"
        disabled={checking || unlock.isPending}
        onClick={() => {
          setFailedCheck(null);
          unlock.reset();
          void query.refetch();
        }}
      >
        <RotateCcw className="h-3.5 w-3.5" /> Refresh protection review
      </Button>
    </section>
  );
  return { ready, ensureCurrent, review };
}
