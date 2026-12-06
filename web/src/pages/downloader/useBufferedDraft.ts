import * as React from "react";

/** Idle time after the last keystroke before the draft reaches the page. */
const DRAFT_SYNC_MS = 250;

/**
 * Keeps a search box's draft local to its card so typing re-renders only the
 * card, not the whole Discover page. The page learns the draft once typing
 * pauses, when focus leaves the form, on submit (`flush`) and on unmount, so
 * every page action that reads the draft (scope and Doujin Provider switches,
 * session persistence) still sees what was typed. A new draft from the page
 * (a Doujin Provider switch, a suggested-artist search, a restored session) replaces
 * the local one.
 */
export function useBufferedDraft(
  draft: string,
  onDraftChange: (next: string) => void
) {
  const [value, setValue] = React.useState(draft);
  const valueRef = React.useRef(draft);
  // The last draft both sides agree on: what the page sent or was sent.
  const syncedRef = React.useRef(draft);
  const onDraftChangeRef = React.useRef(onDraftChange);
  React.useLayoutEffect(() => {
    onDraftChangeRef.current = onDraftChange;
  }, [onDraftChange]);

  React.useLayoutEffect(() => {
    if (draft !== syncedRef.current) {
      syncedRef.current = draft;
      valueRef.current = draft;
      setValue(draft);
    }
  }, [draft]);

  const change = React.useCallback((next: string) => {
    valueRef.current = next;
    setValue(next);
  }, []);

  /** Sends the local draft (or `next`) to the page now; returns what was sent. */
  const flush = React.useCallback((next: string = valueRef.current) => {
    if (next !== syncedRef.current) {
      syncedRef.current = next;
      onDraftChangeRef.current(next);
    }
    return next;
  }, []);

  React.useEffect(() => {
    if (value === syncedRef.current) return undefined;
    const timer = window.setTimeout(() => flush(), DRAFT_SYNC_MS);
    return () => window.clearTimeout(timer);
  }, [value, flush]);

  React.useEffect(() => () => void flush(), [flush]);

  return { value, change, flush };
}
