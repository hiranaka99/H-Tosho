import * as React from "react";
import { ReloadDialog, ReloadMessage } from "../components/ReloadMessage";

interface Part<P> {
  default: React.ComponentType<P>;
}
type Load<P> = () => Promise<Part<P>>;

/**
 * `React.lazy` for a page or card. Built files are named by their content, so
 * an update removes the ones an open tab still asks for; the part is then
 * replaced by the reload message, and the rest of the page stays as it is.
 */
export function lazyPart<P>(load: Load<P>) {
  return React.lazy(() =>
    load().catch((): Part<P> => ({ default: ReloadMessage }))
  );
}

/**
 * `React.lazy` for a dialog. `dismiss` picks from the dialog's props what
 * closes it, or null while it is closed, so the reload message shown instead
 * can be put away and comes back when the dialog is next opened.
 */
export function lazyDialog<P>(
  load: Load<P>,
  dismiss: (props: P) => (() => void) | null | undefined
) {
  function OutdatedDialog(props: P) {
    const onDismiss = dismiss(props);
    return onDismiss && <ReloadDialog onDismiss={onDismiss} />;
  }
  return React.lazy(() =>
    load().catch((): Part<P> => ({ default: OutdatedDialog }))
  );
}
