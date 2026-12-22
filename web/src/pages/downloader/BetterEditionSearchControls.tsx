import * as React from "react";
import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { CheckCircle2, Loader2, Search } from "lucide-react";
import {
  BETTER_EDITION_EHENTAI_LIMIT_NOTE,
  BETTER_EDITION_MEMORY_DAYS,
  type BetterEditionLibraries,
} from "../../../../server/src/contracts/betterEditionSearch";
import {
  betterEditionLibraries,
  saveBetterEditionLibraries,
} from "../../lib/api/betterEditions";
import { ApiError } from "../../lib/api/core";
import { recommendationLibraries } from "../../lib/api/recommendations";
import { useStartBetterEditionSearch } from "../../lib/betterEditions";
import { createLibrarySelectionQueue } from "../../lib/librarySelectionQueue";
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
    queryFn: betterEditionLibraries,
  });
  return { ticked: saved.data?.libraryIds, saved };
}

/**
 * Saves the ticked libraries Kavita still has: a library deleted from Kavita
 * since it was ticked is not saved again. Resolves with what was saved.
 */
async function saveKnownLibraries(
  qc: QueryClient,
  libraryIds: number[]
): Promise<number[]> {
  const known = qc.getQueryData<{ id: number }[]>(
    queryKeys.recommendationLibraries()
  );
  const reply = await saveBetterEditionLibraries(
    known
      ? libraryIds.filter((id) => known.some((library) => library.id === id))
      : libraryIds
  );
  return reply.libraryIds;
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
    queryFn: recommendationLibraries,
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

  // Each tick shows at once; saves go one at a time, carrying the latest
  // ticks, and a failed save undoes only the ticks it carried.
  const [unsaved, setUnsaved] = React.useState<ReadonlySet<number>>(
    () => new Set()
  );
  const [selection] = React.useState(() =>
    createLibrarySelectionQueue({
      getCurrent: () =>
        qc.getQueryData<BetterEditionLibraries>(
          queryKeys.betterEditionLibraries()
        )?.libraryIds,
      setSelection: (libraryIds) =>
        qc.setQueryData<BetterEditionLibraries>(
          queryKeys.betterEditionLibraries(),
          { libraryIds }
        ),
      save: (libraryIds) => saveKnownLibraries(qc, libraryIds),
      onError: (e) =>
        toast({
          tone: "danger",
          title: "Could not save the libraries to search",
          description: e.message,
        }),
      onPending: setUnsaved,
    })
  );

  // Pending until the tab shows the search, so the buttons stay disabled.
  const start = useStartBetterEditionSearch();
  const search = (searchEverythingAgain: boolean) =>
    start.mutate({
      libraryIds: tickedHere,
      ...(searchEverythingAgain ? { searchEverythingAgain } : {}),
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
            const saving = unsaved.has(library.id);
            return (
              <Button
                key={library.id}
                size="sm"
                variant="outline"
                aria-pressed={included}
                disabled={ticked === undefined}
                onClick={() => selection.toggle(library.id)}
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
          onClick={() => search(false)}
        >
          <Search className="h-4 w-4" aria-hidden="true" /> Find better editions
        </Button>
        <Button
          type="button"
          variant="outline"
          className="max-lg:min-h-11 pointer-coarse:min-h-11"
          aria-describedby={describedBy}
          disabled={disabledReason !== null}
          onClick={() => search(true)}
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
