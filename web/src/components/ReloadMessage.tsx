import * as React from "react";
import { createPortal } from "react-dom";
import { OUT_OF_DATE_EVENT } from "../lib/api/core";
import { Button } from "./ui";

const TITLE = "H-Tosho was updated";
const DESCRIPTION =
  "This tab still runs the older version. Reload the page to continue. Changes you haven't saved here will be lost.";

function ReloadButton() {
  return (
    <Button size="sm" onClick={() => window.location.reload()}>
      Reload
    </Button>
  );
}

/** Tells the user this tab is out of date, in the place of what it can't show. */
export function ReloadMessage() {
  return (
    <div
      role="alert"
      className="flex max-w-md flex-col items-start gap-3 rounded-xl border border-border bg-surface p-4"
    >
      <div>
        <p className="font-medium">{TITLE}</p>
        <p className="mt-1 text-sm text-muted">{DESCRIPTION}</p>
      </div>
      <ReloadButton />
    </div>
  );
}

/**
 * The same message over whatever is open. A native dialog, because the shared
 * dialog component is itself a file an update can take away.
 */
export function ReloadDialog({ onDismiss }: { onDismiss: () => void }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();

  React.useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return undefined;
    // A Radix dialog underneath closes, losing its edits, when the document
    // sees a press or focus outside it. Keep this dialog's own events here.
    const keep = (event: Event) => event.stopPropagation();
    dialog.addEventListener("pointerdown", keep);
    dialog.addEventListener("focusin", keep);
    dialog.showModal();
    return () => {
      // Closing, unlike removal, returns focus to where it was.
      dialog.close();
      dialog.removeEventListener("pointerdown", keep);
      dialog.removeEventListener("focusin", keep);
    };
  }, []);

  React.useEffect(() => {
    // On the window, ahead of the document listener of a dialog underneath.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onDismiss();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onDismiss]);

  return createPortal(
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
      className="pointer-events-auto m-auto w-[calc(100vw-1rem)] max-w-md rounded-2xl border border-border bg-surface p-4 text-foreground shadow-2xl backdrop:bg-black/50 sm:p-5"
    >
      <h2 id={titleId} className="text-base font-semibold tracking-tight">
        {TITLE}
      </h2>
      <p id={descriptionId} className="mt-1 text-sm text-muted">
        {DESCRIPTION}
      </p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="outline" onClick={onDismiss}>
          Not now
        </Button>
        <ReloadButton />
      </div>
    </dialog>,
    document.body
  );
}

/** Shows the message when the server refuses a change from an older tab. */
export function ReloadPrompt() {
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(OUT_OF_DATE_EVENT, show);
    return () => window.removeEventListener(OUT_OF_DATE_EVENT, show);
  }, []);
  const dismiss = React.useCallback(() => setOpen(false), []);
  return open ? <ReloadDialog onDismiss={dismiss} /> : null;
}
