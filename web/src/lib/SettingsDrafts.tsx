import * as React from "react";
import { AuthContext } from "./appContexts";
import { useStableCallback } from "./useStableCallback";

/**
 * Each settings section's draft value type, by section id. The settings page
 * declares its sections here by declaration merging, so the store hands every
 * section back its own value type.
 */
export interface SettingsDraftValues {}
export type SettingsDraftId = Extract<keyof SettingsDraftValues, string>;

type DraftStatus = "clean" | "dirty" | "pending" | "saved" | "error";
interface DraftEntry<T> {
  label: string;
  value: T;
  baseline: T;
  valueJson: string;
  baselineJson: string;
  isDirty: boolean;
  revision: number;
  initialized: boolean;
  pending: boolean;
  saved: boolean;
  error: string;
  valid: boolean;
  save?: () => Promise<void>;
  /** Runs when the section's changes are discarded, from the section or the page. */
  onDiscard?: () => void;
}
/**
 * Every registered section's entry, typed by its id. Generic in the registry
 * so `DraftEntries<V>[K]` stays `DraftEntry<V[K]>` for a generic id `K`.
 */
type DraftEntries<V = SettingsDraftValues> = {
  [K in keyof V]?: DraftEntry<V[K]>;
};

/** `entries[id] = entry`, written generically so the compiler can relate the id to its entry. */
function putEntry<V, K extends keyof V>(
  entries: DraftEntries<V>,
  id: K,
  entry: DraftEntry<V[K]>
): void {
  entries[id] = entry;
}
interface DraftStore {
  entries: DraftEntries;
  /** Registered ids, in registration order. */
  ids: SettingsDraftId[];
  subscribeEntry: (id: SettingsDraftId, listener: () => void) => () => void;
  entryRevision: (id: SettingsDraftId) => number;
  subscribeNav: (listener: () => void) => () => void;
  navRevision: () => number;
  notifyEntry: (id: SettingsDraftId) => void;
  notifyAll: () => void;
}

/** The registered entries with their ids, in registration order. */
function entryList(
  store: Pick<DraftStore, "entries" | "ids">
): [SettingsDraftId, DraftEntry<unknown>][] {
  const list: [SettingsDraftId, DraftEntry<unknown>][] = [];
  for (const id of store.ids) {
    const entry = store.entries[id];
    if (entry) list.push([id, entry]);
  }
  return list;
}
const DraftContext = React.createContext<DraftStore | null>(null);
const serialize = (value: unknown) => JSON.stringify(value) ?? "";

function updateDirty<T>(entry: DraftEntry<T>, updateBaseline = false): void {
  entry.valueJson = serialize(entry.value);
  if (updateBaseline) entry.baselineJson = serialize(entry.baseline);
  entry.isDirty = entry.valueJson !== entry.baselineJson;
}

/**
 * Entry changes go through these functions, which look the entry up in the
 * store, so components never mutate an entry they read during render.
 */
function updateEntry<K extends SettingsDraftId>(
  store: DraftStore,
  id: K,
  change: (entry: DraftEntry<SettingsDraftValues[K]>) => boolean | void
): void {
  const entry = store.entries[id];
  if (entry && change(entry) !== false) store.notifyEntry(id);
}

function revertToBaseline<T>(entry: DraftEntry<T>): void {
  entry.value = entry.baseline;
  entry.valueJson = entry.baselineJson;
  entry.isDirty = false;
  entry.error = "";
  entry.saved = false;
  entry.onDiscard?.();
}

/** Adopt a newer server value, unless the section has unsaved edits or a save in flight. */
function adoptSource<T>(entry: DraftEntry<T>, source: T): boolean {
  if (entry.pending || (entry.initialized && entry.isDirty)) return false;
  // Same object as the baseline already in the store: nothing to compare.
  if (entry.initialized && Object.is(source, entry.baseline)) return false;
  const sourceJson = serialize(source);
  if (entry.initialized && sourceJson === entry.baselineJson) return false;
  entry.value = source;
  entry.baseline = source;
  entry.valueJson = sourceJson;
  entry.baselineJson = sourceJson;
  entry.isDirty = false;
  entry.initialized = true;
  return true;
}

/** A state update given as a function of the previous value (settings drafts are never functions). */
function isUpdater<T>(
  next: React.SetStateAction<T>
): next is (previous: T) => T {
  return typeof next === "function";
}

/** The entry `useSettingsDraft` registered for `id` during this render. */
function registeredEntry<K extends SettingsDraftId>(
  store: DraftStore,
  id: K
): DraftEntry<SettingsDraftValues[K]> {
  const entry = store.entries[id];
  if (!entry) throw new Error(`Settings draft "${id}" was not registered`);
  return entry;
}

async function saveEntry<K extends SettingsDraftId>(
  store: DraftStore,
  id: K,
  save: (
    value: SettingsDraftValues[K]
  ) => Promise<SettingsDraftValues[K] | void>,
  valid: (value: SettingsDraftValues[K]) => boolean
): Promise<void> {
  const entry = store.entries[id];
  if (!entry?.isDirty) return;
  const submitted = entry.value;
  if (entry.pending || !valid(submitted))
    throw new Error(`${entry.label} has invalid or pending changes.`);
  const submittedJson = serialize(submitted);
  entry.pending = true;
  entry.error = "";
  store.notifyEntry(id);
  try {
    const result = await save(submitted);
    const persisted = result === undefined ? submitted : result;
    if (entry.valueJson === submittedJson) entry.value = persisted;
    entry.baseline = persisted;
    updateDirty(entry, true);
    entry.initialized = true;
    entry.saved = true;
  } catch (cause) {
    entry.error = cause instanceof Error ? cause.message : String(cause);
    throw cause;
  } finally {
    entry.pending = false;
    store.notifyEntry(id);
  }
}

function navSignature(store: Pick<DraftStore, "entries" | "ids">): string {
  let out = "";
  for (const [id, entry] of entryList(store)) {
    if (entry.isDirty || entry.pending) {
      out += `${id}:${entry.isDirty ? 1 : 0}:${entry.pending ? 1 : 0}:${entry.valid ? 1 : 0}:${entry.save ? 1 : 0};`;
    }
  }
  return out;
}

export function SettingsDraftsProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [store] = React.useState<DraftStore>(() => {
    const entries: DraftEntries = {};
    const ids: SettingsDraftId[] = [];
    const entryListeners = new Map<string, Set<() => void>>();
    const navListeners = new Set<() => void>();
    let navRev = 0;
    let lastNavSig = "";
    const maybeNotifyNav = () => {
      const nextSig = navSignature({ entries, ids });
      if (nextSig !== lastNavSig) {
        lastNavSig = nextSig;
        navRev++;
        navListeners.forEach((listener) => listener());
      }
    };
    return {
      entries,
      ids,
      subscribeEntry: (id, listener) => {
        let set = entryListeners.get(id);
        if (!set) {
          set = new Set();
          entryListeners.set(id, set);
        }
        const idListeners = set;
        idListeners.add(listener);
        return () => {
          idListeners.delete(listener);
          if (idListeners.size === 0) entryListeners.delete(id);
        };
      },
      entryRevision: (id) => entries[id]?.revision ?? 0,
      subscribeNav: (listener) => {
        navListeners.add(listener);
        return () => {
          navListeners.delete(listener);
        };
      },
      navRevision: () => navRev,
      notifyEntry: (id) => {
        const entry = entries[id];
        if (entry) entry.revision++;
        entryListeners.get(id)?.forEach((listener) => listener());
        maybeNotifyNav();
      },
      notifyAll: () => {
        for (const [id, entry] of entryList({ entries, ids })) {
          entry.revision++;
          entryListeners.get(id)?.forEach((listener) => listener());
        }
        maybeNotifyNav();
      },
    };
  });
  // This provider lives inside AuthProvider, so logout destroys all in-memory
  // drafts, including passwords and keys. Nothing is written to browser storage.
  return (
    <DraftContext.Provider value={store}>{children}</DraftContext.Provider>
  );
}

function useDraftStore() {
  const store = React.useContext(DraftContext);
  if (!store) throw new Error("Settings drafts require SettingsDraftsProvider");
  return store;
}

export function useSettingsDraft<K extends SettingsDraftId>({
  id,
  label,
  initial,
  source,
  valid = () => true,
  save,
  onDiscard,
}: {
  id: K;
  label: string;
  initial: SettingsDraftValues[K];
  source?: SettingsDraftValues[K];
  valid?: (value: SettingsDraftValues[K]) => boolean;
  save: (
    value: SettingsDraftValues[K]
  ) => Promise<SettingsDraftValues[K] | void>;
  /**
   * Clears what the section shows about its edited values (a test result,
   * say) when its changes are discarded, here or by the page's Discard.
   */
  onDiscard?: () => void;
}) {
  type T = SettingsDraftValues[K];
  const store = useDraftStore();
  if (!store.entries[id]) {
    const initialValue = source ?? initial;
    const json = serialize(initialValue);
    const created: DraftEntry<T> = {
      label,
      value: initialValue,
      baseline: initialValue,
      valueJson: json,
      baselineJson: json,
      isDirty: false,
      revision: 0,
      initialized: source !== undefined,
      pending: false,
      saved: false,
      error: "",
      valid: true,
    };
    putEntry(store.entries, id, created);
    store.ids.push(id);
  }
  const subscribe = React.useCallback(
    (listener: () => void) => store.subscribeEntry(id, listener),
    [store, id]
  );
  const getSnapshot = React.useCallback(
    () => store.entryRevision(id),
    [store, id]
  );
  React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const entry = registeredEntry(store, id);
  const latestSave = useStableCallback(save);
  const latestValid = useStableCallback(valid);
  const latestOnDiscard = useStableCallback(() => onDiscard?.());
  const isValid = valid(entry.value);
  React.useLayoutEffect(() => {
    updateEntry(store, id, (current) => {
      if (current.valid === isValid) return false;
      current.valid = isValid;
      return true;
    });
  }, [id, isValid, store]);
  React.useEffect(() => {
    if (source === undefined) return;
    updateEntry(store, id, (current) => adoptSource(current, source));
  }, [source, id, store]);
  const setValue = React.useCallback(
    (next: React.SetStateAction<T>) =>
      updateEntry(store, id, (current) => {
        current.value = isUpdater(next) ? next(current.value) : next;
        current.saved = false;
        current.error = "";
        current.valid = latestValid(current.value);
        updateDirty(current);
      }),
    [id, store, latestValid]
  );
  const saveDraft = React.useCallback(
    () => saveEntry(store, id, latestSave, latestValid),
    [id, store, latestSave, latestValid]
  );
  React.useLayoutEffect(() => {
    // `save` only matters to the page save bar for changed or saving sections;
    // a clean section mounting needs no extra render.
    updateEntry(store, id, (current) => {
      current.save = saveDraft;
      current.onDiscard = latestOnDiscard;
      return current.isDirty || current.pending;
    });
    return () => {
      const current = store.entries[id];
      if (!current) return;
      current.save = undefined;
      current.onDiscard = undefined;
    };
  }, [id, saveDraft, latestOnDiscard, store]);
  const status: DraftStatus = entry.pending
    ? "pending"
    : entry.error
      ? "error"
      : entry.isDirty
        ? "dirty"
        : entry.saved
          ? "saved"
          : "clean";
  return {
    value: entry.value,
    setValue,
    save: saveDraft,
    submit: () => {
      void saveDraft().catch(() => {
        /* The section displays the rejection. */
      });
    },
    discard: () => updateEntry(store, id, revertToBaseline),
    dirty: entry.isDirty,
    pending: entry.pending,
    valid: isValid,
    status,
    error: entry.error,
    canSave: entry.isDirty && isValid && !entry.pending,
  };
}

/** A section's own save state; the page-level save bar owns the Save action. */
export function DraftFeedback({
  draft,
  hideSaved = false,
  hideError = false,
}: {
  draft: { status: DraftStatus; error: string; valid: boolean };
  hideSaved?: boolean;
  hideError?: boolean;
}) {
  if (
    draft.status === "clean" ||
    (hideSaved && draft.status === "saved") ||
    (hideError && draft.status === "error")
  )
    return null;
  const text =
    draft.status === "pending"
      ? "Saving…"
      : draft.status === "error"
        ? draft.error
        : draft.status === "dirty"
          ? draft.valid
            ? "Unsaved"
            : "Fix highlighted fields"
          : "Saved";
  return (
    <p
      role={draft.status === "error" ? "alert" : "status"}
      className={`text-xs break-words ${draft.status === "error" || (draft.status === "dirty" && !draft.valid) ? "text-danger" : draft.status === "saved" ? "text-success" : "text-muted"}`}
    >
      {text}
    </p>
  );
}

interface SaveAllFailure {
  id: SettingsDraftId;
  label: string;
  cause: unknown;
}

/** A changed section Save all skipped; its message follows the section's label. */
class SectionNotSavedError extends Error {}

const joinLabels = (labels: string[]) =>
  labels.length <= 2
    ? labels.join(" and ")
    : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;

/**
 * Save all finished with some sections unsaved. Their drafts stay in place to
 * fix and save again; `ids` lists them so the page can point to them.
 */
export class SaveAllError extends Error {
  readonly ids: SettingsDraftId[];
  constructor(saved: string[], failed: SaveAllFailure[]) {
    const reasons = failed.map(({ label, cause }) =>
      cause instanceof SectionNotSavedError
        ? `${label} ${cause.message}`
        : `${label} was not saved. ${cause instanceof Error ? cause.message : String(cause)}`
    );
    super(
      [saved.length ? `Saved ${joinLabels(saved)}.` : "", ...reasons]
        .filter(Boolean)
        .join(" "),
      { cause: failed.map(({ cause }) => cause) }
    );
    this.name = "SaveAllError";
    this.ids = failed.map(({ id }) => id);
  }
}

export function useSettingsNavigation() {
  const store = useDraftStore();
  React.useSyncExternalStore(
    store.subscribeNav,
    store.navRevision,
    store.navRevision
  );
  // Keep hidden gallery drafts in memory, outside Save all and the navigation guard.
  const off = React.useContext(AuthContext)?.doujinFeatures === "off";
  const list = entryList(store).filter(
    ([id]) =>
      !off ||
      (id !== "downloader" &&
        id !== "nhentai-api-key" &&
        id !== "ehentai-account")
  );
  const entries = list.map(([, entry]) => entry);
  const changed = entries.filter((entry) => entry.isDirty);
  return {
    dirty: changed.length > 0,
    pending: entries.some((entry) => entry.pending),
    labels: changed.map((entry) => entry.label),
    dirtyIds: list.filter(([, entry]) => entry.isDirty).map(([id]) => id),
    /** Changed sections that cannot be saved until a field is fixed. */
    invalid: list
      .filter(([, entry]) => entry.isDirty && !entry.valid)
      .map(([id, entry]) => ({ id, label: entry.label })),
    canSave:
      changed.length > 0 &&
      changed.every((entry) => entry.valid && !entry.pending && entry.save),
    saveAll: async () => {
      // Sections save at the same time; sections sharing a stored record
      // serialize their own writes. Every section finishes before this
      // settles, so the result names both the saved and the failed ones.
      const toSave = list.filter(([, entry]) => entry.isDirty);
      const results = await Promise.allSettled(
        toSave.map(async ([, entry]) => {
          if (!entry.valid)
            throw new SectionNotSavedError("has fields to fix.");
          if (entry.pending) throw new SectionNotSavedError("is still saving.");
          if (!entry.save)
            throw new SectionNotSavedError("cannot be saved yet.");
          await entry.save();
        })
      );
      const saved: string[] = [];
      const failed: SaveAllFailure[] = [];
      results.forEach((result, index) => {
        const [id, entry] = toSave[index];
        if (result.status === "fulfilled") saved.push(entry.label);
        else failed.push({ id, label: entry.label, cause: result.reason });
      });
      if (failed.length) throw new SaveAllError(saved, failed);
    },
    discardAll: () => {
      for (const [, entry] of list) revertToBaseline(entry);
      store.notifyAll();
    },
  };
}
