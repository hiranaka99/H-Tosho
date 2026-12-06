export interface LibrarySelectionQueueOptions {
  /** The ticked libraries as shown, from the query cache (may hold unsaved ticks). */
  getCurrent: () => readonly number[] | undefined;
  /** Shows a selection: written into the query cache. */
  setSelection: (libraryIds: number[]) => void;
  /** Saves a whole selection; resolves with what the server saved. */
  save: (libraryIds: number[]) => Promise<readonly number[]>;
  /** A save failed; its changes are already undone. */
  onError: (error: Error) => void;
  /** The libraries whose latest tick is not saved yet, after every change. */
  onPending?: (libraryIds: ReadonlySet<number>) => void;
}

export interface LibrarySelectionQueue {
  /** Ticks or unticks one library at once and queues the save. */
  toggle: (libraryId: number) => void;
}

/** One tick: the library is to be searched, or not. */
interface Change {
  libraryId: number;
  include: boolean;
}

function applyChanges(
  base: readonly number[],
  changes: readonly Change[]
): number[] {
  let ids = [...base];
  for (const { libraryId, include } of changes) {
    ids = ids.filter((id) => id !== libraryId);
    if (include) ids.push(libraryId);
  }
  return ids;
}

const sameSelection = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

/**
 * The ticked libraries of a Better Edition Search, saved one request at a
 * time. A tick shows at once; ticks made while a save is pending are saved
 * together in the next request, as the latest selection. A failed save undoes
 * only the ticks it carried, so ticks made since survive and are saved next.
 */
export function createLibrarySelectionQueue(
  options: LibrarySelectionQueueOptions
): LibrarySelectionQueue {
  /** What the server last saved, while changes are pending. */
  let confirmed: readonly number[] = [];
  const pending: Change[] = [];
  let saving = false;

  const reportPending = () =>
    options.onPending?.(new Set(pending.map((change) => change.libraryId)));

  const drain = async () => {
    saving = true;
    while (pending.length > 0) {
      const carried = pending.length;
      const target = applyChanges(confirmed, pending);
      if (sameSelection(target, confirmed)) {
        pending.splice(0, carried);
        continue;
      }
      try {
        confirmed = await options.save(target);
        pending.splice(0, carried);
        options.setSelection(applyChanges(confirmed, pending));
      } catch (cause) {
        pending.splice(0, carried);
        options.setSelection(applyChanges(confirmed, pending));
        options.onError(
          cause instanceof Error ? cause : new Error(String(cause))
        );
      }
      reportPending();
    }
    saving = false;
    reportPending();
  };

  return {
    toggle: (libraryId) => {
      const current = options.getCurrent();
      if (!current) return;
      if (!saving) confirmed = current;
      const change = { libraryId, include: !current.includes(libraryId) };
      pending.push(change);
      options.setSelection(applyChanges(current, [change]));
      reportPending();
      if (!saving) void drain();
    },
  };
}
