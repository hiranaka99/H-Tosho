import * as React from "react";
import { useStableCallback } from "../../lib/useStableCallback";

/** Idle time after the last keystroke before the draft reaches the page. */
const DRAFT_SYNC_MS = 250;

/**
 * Keeps a search box's draft local so typing re-renders only its card. The page
 * learns it once typing pauses, on blur, on submit (`flush`) and on unmount, so
 * page actions still see what was typed. A new draft from the page wins.
 */
export function useBufferedDraft(
  draft: string,
  onDraftChange: (next: string) => void
) {
  const [value, setValue] = React.useState(draft);
  const valueRef = React.useRef(draft);
  // The last draft both sides agree on: what the page sent or was sent.
  const syncedRef = React.useRef(draft);
  const sendDraft = useStableCallback(onDraftChange);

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
  const flush = React.useCallback(
    (next: string = valueRef.current) => {
      if (next !== syncedRef.current) {
        syncedRef.current = next;
        sendDraft(next);
      }
      return next;
    },
    [sendDraft]
  );

  React.useEffect(() => {
    if (value === syncedRef.current) return undefined;
    const timer = window.setTimeout(() => flush(), DRAFT_SYNC_MS);
    return () => window.clearTimeout(timer);
  }, [value, flush]);

  React.useEffect(() => () => void flush(), [flush]);

  return { value, change, flush };
}
