import * as React from "react";
import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Search } from "lucide-react";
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
import { libraries as kavitaLibraries } from "../../lib/api/libraries";
import { useStartBetterEditionSearch } from "../../lib/betterEditions";
import { queryKeys } from "../../lib/queryKeys";
import { notifyError } from "../../lib/toast";
import { useEhentaiAccount } from "../../lib/useEhentaiAccount";
import { Button, Card } from "../../components/ui";
import { LibraryChip, LibraryChips } from "./LibraryChips";
import { usePendingJobIds } from "../../lib/jobsQuery";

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
function saveKnownLibraries(
  qc: QueryClient,
  libraryIds: number[]
): Promise<BetterEditionLibraries> {
  const known = qc.getQueryData<{ id: number }[]>(queryKeys.libraries());
  return saveBetterEditionLibraries(
    known
      ? libraryIds.filter((id) => known.some((library) => library.id === id))
      : libraryIds
  );
}

const TICK_KEY = ["better-edition-library-tick"] as const;

/**
 * Ticks show at once and are saved one request at a time, each carrying every
 * tick made so far; ticks an earlier request already carried send nothing. A
 * failed save undoes only its own tick.
 */
function useLibraryTicks() {
  const qc = useQueryClient();
  const key = queryKeys.betterEditionLibraries();
  const read = () => qc.getQueryData<BetterEditionLibraries>(key)?.libraryIds;
  const flip = (libraryId: number) =>
    qc.setQueryData<BetterEditionLibraries>(key, (current) => {
      if (!current) return undefined;
      const rest = current.libraryIds.filter((id) => id !== libraryId);
      return {
        libraryIds:
          rest.length < current.libraryIds.length ? rest : [...rest, libraryId],
      };
    });
  /** The selection the last request saved, while more ticks are waiting. */
  const confirmed = React.useRef<string | null>(null);
  const { mutate } = useMutation({
    mutationKey: TICK_KEY,
    scope: { id: TICK_KEY[0] },
    mutationFn: async (_libraryId: number) => {
      const shown = read();
      if (!shown) return;
      const sent = shown.toSorted((a, b) => a - b).join();
      if (sent === confirmed.current) return;
      await saveKnownLibraries(qc, shown);
      confirmed.current = sent;
    },
    onError: (error, libraryId) => {
      // A newer tick of the same library has already replaced this one.
      const pending = qc.isMutating({
        mutationKey: TICK_KEY,
        predicate: ({ state }) => state.variables === libraryId,
      });
      if (pending <= 1) flip(libraryId);
      notifyError("Could not save the libraries to search")(error);
    },
    onSettled: () => {
      if (qc.isMutating({ mutationKey: TICK_KEY }) <= 1)
        confirmed.current = null;
    },
  });
  const unsaved = usePendingJobIds(TICK_KEY);
  const toggle = (libraryId: number) => {
    // A read already on its way would show the libraries without this tick.
    void qc.cancelQueries({ queryKey: key });
    flip(libraryId);
    mutate(libraryId);
  };
  return { unsaved, toggle };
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
  const reasonId = React.useId();
  const hintId = React.useId();
  const ehentaiNoteId = React.useId();
  // E-Hentai is searched only while an account is saved.
  const searchesEhentai = useEhentaiAccount().data?.configured === true;
  const libraries = useQuery({
    queryKey: queryKeys.libraries(),
    queryFn: kavitaLibraries,
    retry: false,
  });
  const { ticked, saved } = useBetterEditionLibraries();
  // A library deleted from Kavita since it was ticked is not searched.
  const tickedHere = (libraries.data ?? [])
    .filter((library) => ticked?.includes(library.id))
    .map((library) => library.id);

  const { unsaved, toggle } = useLibraryTicks();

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
        <LibraryChips
          label="Libraries to search for better editions"
          caption="Search libraries"
        >
          {libraries.data.map((library) => {
            const included = tickedHere.includes(library.id);
            return (
              <LibraryChip
                key={library.id}
                name={library.name}
                on={included}
                pending={unsaved.has(library.id)}
                disabled={ticked === undefined}
                title={
                  included
                    ? `Leave ${library.name} out of the search`
                    : `Search ${library.name} for better editions`
                }
                onToggle={() => toggle(library.id)}
              />
            );
          })}
        </LibraryChips>
      )}
      <div
        data-better-edition-search-actions
        className="flex min-w-0 flex-wrap items-center gap-2"
      >
        <Button
          type="button"
          aria-describedby={describedBy}
          disabled={disabledReason !== null}
          onClick={() => search(false)}
        >
          <Search className="h-4 w-4" aria-hidden="true" /> Find better editions
        </Button>
        <Button
          type="button"
          variant="outline"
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
