import { useCallback, useSyncExternalStore } from "react";

interface Editor {
  id: number;
}

interface WatchRowState {
  expanded: boolean;
  editor: Editor | null;
  pending: boolean;
  error: string | null;
}

const initial: WatchRowState = {
  expanded: false,
  editor: null,
  pending: false,
  error: null,
};

/** One store per drawer, so a change to one watch re-renders only its row. */
export function createWatchRows() {
  const states = new Map<number, WatchRowState>();
  const listeners = new Map<number, Set<() => void>>();
  let editing: Editor | null = null;

  function get(id: number) {
    return states.get(id) ?? initial;
  }
  function update(id: number, patch: Partial<WatchRowState>) {
    states.set(id, { ...get(id), ...patch });
    listeners.get(id)?.forEach((notify) => notify());
  }
  function subscribe(id: number, notify: () => void) {
    const group = listeners.get(id) ?? new Set<() => void>();
    listeners.set(id, group);
    group.add(notify);
    return () => {
      group.delete(notify);
      if (!group.size) listeners.delete(id);
    };
  }

  return {
    get,
    subscribe,
    beginChange(id: number) {
      if (get(id).pending) return false;
      update(id, { pending: true, error: null });
      return true;
    },
    finishChange(id: number, error: string | null) {
      update(id, { pending: false, error });
    },
    toggleExpanded(id: number) {
      update(id, { expanded: !get(id).expanded });
    },
    openEditor(id: number) {
      if (editing) update(editing.id, { editor: null });
      editing = { id };
      update(id, { editor: editing });
    },
    /** Closes this editor and says whether it was still the open one. */
    closeEditor(editor: Editor) {
      // An earlier save may finish after a different draft has opened.
      if (editor !== editing) return false;
      editing = null;
      update(editor.id, { editor: null });
      return true;
    },
  };
}

export type WatchRows = ReturnType<typeof createWatchRows>;

export function useWatchRow(rows: WatchRows, id: number) {
  const subscribe = useCallback(
    (notify: () => void) => rows.subscribe(id, notify),
    [rows, id]
  );
  return useSyncExternalStore(subscribe, () => rows.get(id));
}
