import { useCallback, useSyncExternalStore } from "react";

interface Editor {
  id: number;
  focus: "name" | "folder";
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

/** One store per drawer. A watch keeps its state when it moves between folders. */
export function createWatchRows() {
  const states = new Map<number, WatchRowState>();
  const listeners = new Map<number, Set<() => void>>();
  let editing: Editor | null = null;
  let restoreFocus: { id: number; folderId: number | null } | null = null;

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
    // A refresh may have removed the watch that owned the editor.
    isEditing: () => editing !== null && listeners.has(editing.id),
    openEditor(id: number, focus: Editor["focus"] = "name") {
      if (editing) update(editing.id, { editor: null });
      restoreFocus = null;
      editing = { id, focus };
      update(id, { editor: editing });
    },
    closeEditor(editor: Editor, folderId: number | null) {
      // An earlier save may finish after a different draft has opened.
      if (editor !== editing) return;
      editing = null;
      restoreFocus = { id: editor.id, folderId };
      update(editor.id, { editor: null });
    },
    takeFocus(id: number, folderId: number | null) {
      if (restoreFocus?.id !== id || restoreFocus.folderId !== folderId)
        return false;
      restoreFocus = null;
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
