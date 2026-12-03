import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2, Search } from "lucide-react";
import {
  BETTER_EDITION_EHENTAI_LIMIT_NOTE,
  BETTER_EDITION_MEMORY_DAYS,
} from "../../../../server/src/contracts/betterEditionSearch";
import { api, ApiError } from "../../lib/api";
import { queryKeys } from "../../lib/queryKeys";
import { toast } from "../../lib/toast";
import { useEhentaiAccount } from "../../lib/useEhentaiAccount";
import { cn } from "../../lib/utils";
import { Button, Card } from "../../components/ui";

/**
 * The Kavita libraries ticked for a Better Edition Search, as the server saved
 * them. Nothing is ticked until the user ticks a library. `ticked` is
 * undefined until the server has answered.
 */
export function useBetterEditionLibraries() {
  const saved = useQuery({
    queryKey: queryKeys.betterEditionLibraries(),
    queryFn: api.betterEditionLibraries,
  });
  return { ticked: saved.data?.libraryIds, saved };
}

/** Why Kavita's libraries could not be listed, in the words the button shows. */
function unreachableReason(error: unknown): string {
  return error instanceof ApiError && error.status === 503
    ? "Kavita is not connected, so a search cannot start. Connect it in Settings."
    : "Kavita is unreachable, so a search cannot start. The better editions already found are still listed.";
}

/**
 * The library picker of the Better editions tab, with **Find better editions**
 * and **Search everything again**. Either button starts one Task for all the
 * ticked libraries; while it cannot, it is disabled and the reason is shown
 * beside it.
 */
export function BetterEditionSearchControls({
  searching,
}: {
  /** A Better Edition Search is queued or running. */
  searching: boolean;
}) {
  const qc = useQueryClient();
  const reasonId = React.useId();
  const hintId = React.useId();
  const ehentaiNoteId = React.useId();
  // E-Hentai is searched only while an account is saved.
  const searchesEhentai = useEhentaiAccount().data?.configured === true;
  const libraries = useQuery({
    queryKey: queryKeys.recommendationLibraries(),
    queryFn: api.recommendationLibraries,
    retry: false,
  });
  const { ticked, saved } = useBetterEditionLibraries();
  // A library deleted from Kavita since it was ticked is not searched.
  const tickedHere = React.useMemo(
    () =>
      (libraries.data ?? [])
        .filter((library) => ticked?.includes(library.id))
        .map((library) => library.id),
    [libraries.data, ticked]
  );

  const tick = useMutation({
    mutationFn: (library: { id: number; name: string }) =>
      api.saveBetterEditionLibraries(
        tickedHere.includes(library.id)
          ? tickedHere.filter((id) => id !== library.id)
          : [...tickedHere, library.id]
      ),
    onSuccess: (data) =>
      qc.setQueryData(queryKeys.betterEditionLibraries(), data),
    onError: (e) =>
      toast({
        tone: "danger",
        title: "Could not save the libraries to search",
        description: e instanceof Error ? e.message : String(e),
      }),
  });

  const start = useMutation({
    mutationFn: (searchEverythingAgain: boolean) =>
      api.startBetterEditionSearch({
        libraryIds: tickedHere,
        ...(searchEverythingAgain ? { searchEverythingAgain } : {}),
      }),
    // Waited for, so the buttons stay disabled until the tab shows the search.
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.jobs() }),
        qc.invalidateQueries({ queryKey: queryKeys.betterEditions() }),
      ]),
    onError: (e) => {
      // A refusal means a search is active after all: show it.
      void qc.invalidateQueries({ queryKey: queryKeys.betterEditions() });
      toast({
        tone: "danger",
        title: "Could not start the Better Edition Search",
        description: e instanceof Error ? e.message : String(e),
      });
    },
  });

  const unreachable = libraries.isError;
  const loading = libraries.isPending || (saved.isPending && !saved.isError);
  const disabledReason = unreachable
    ? unreachableReason(libraries.error)
    : saved.isError
      ? "The ticked libraries could not be loaded, so a search cannot start."
      : searching || start.isPending
        ? "A Better Edition Search is already queued or running."
        : loading
          ? "Loading your libraries…"
          : !libraries.data?.length
            ? "Kavita has no libraries to search."
            : !tickedHere.length
              ? "Tick at least one library to search."
              : null;
  const describedBy = [
    disabledReason && reasonId,
    hintId,
    searchesEhentai && ehentaiNoteId,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
      {libraries.data && libraries.data.length > 0 && (
        <div
          role="group"
          aria-label="Libraries to search for better editions"
          className="flex min-w-0 flex-wrap items-center gap-2"
        >
          <span className="mr-1 text-xs font-medium text-muted">
            Search libraries
          </span>
          {libraries.data.map((library) => {
            const included = tickedHere.includes(library.id);
            const saving = tick.isPending && tick.variables.id === library.id;
            return (
              <Button
                key={library.id}
                size="sm"
                variant="outline"
                aria-pressed={included}
                disabled={ticked === undefined || tick.isPending}
                onClick={() => tick.mutate(library)}
                title={
                  included
                    ? `Leave ${library.name} out of the search`
                    : `Search ${library.name} for better editions`
                }
                className={cn(
                  "min-h-9 max-w-full max-lg:min-h-11 pointer-coarse:min-h-11",
                  included
                    ? "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15"
                    : "text-muted"
                )}
              >
                {saving ? (
                  <Loader2
                    className="h-3.5 w-3.5 shrink-0 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <CheckCircle2
                    className={cn(
                      "h-3.5 w-3.5 shrink-0",
                      !included && "opacity-0"
                    )}
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">{library.name}</span>
              </Button>
            );
          })}
        </div>
      )}
      <div
        data-better-edition-search-actions
        className="flex min-w-0 flex-wrap items-center gap-2"
      >
        <Button
          type="button"
          className="max-lg:min-h-11 pointer-coarse:min-h-11"
          aria-describedby={describedBy}
          disabled={disabledReason !== null}
          onClick={() => start.mutate(false)}
        >
          <Search className="h-4 w-4" aria-hidden="true" /> Find better editions
        </Button>
        <Button
          type="button"
          variant="outline"
          className="max-lg:min-h-11 pointer-coarse:min-h-11"
          aria-describedby={describedBy}
          disabled={disabledReason !== null}
          onClick={() => start.mutate(true)}
        >
          Search everything again
        </Button>
        {(unreachable || saved.isError) && (
          <Button
            type="button"
            variant="ghost"
            className="max-lg:min-h-11 pointer-coarse:min-h-11"
            onClick={() => {
              void libraries.refetch();
              void saved.refetch();
            }}
          >
            Retry
          </Button>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-1 text-sm">
        {disabledReason && (
          <p
            id={reasonId}
            className={
              unreachable || saved.isError ? "text-warning" : "text-muted"
            }
          >
            {disabledReason}
          </p>
        )}
        <p id={hintId} className="text-xs text-muted">
          One search covers every ticked library and skips copies searched in
          the last {BETTER_EDITION_MEMORY_DAYS} days. Search everything again
          includes them.
        </p>
        {searchesEhentai && (
          <p id={ehentaiNoteId} className="text-xs text-muted">
            {BETTER_EDITION_EHENTAI_LIMIT_NOTE}
          </p>
        )}
      </div>
    </Card>
  );
}
