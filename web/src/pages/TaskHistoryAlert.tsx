import * as Alert from "@radix-ui/react-alert-dialog";
import { useRef, useState } from "react";
import { Button } from "../components/ui";

export default function TaskHistoryAlert({
  target,
  title,
  description,
  confirmLabel,
  onConfirm,
  onOpenChange,
}: {
  target: number | "all";
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const [opener] = useState(() => document.activeElement);
  const confirmed = useRef(false);
  return (
    <Alert.Root open onOpenChange={onOpenChange}>
      <Alert.Portal>
        <Alert.Overlay className="dialog-overlay fixed inset-0 z-[58] bg-black/50" />
        <Alert.Content
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (document.activeElement !== document.body) return;
            // The alert can unmount before navigation closes the details panel.
            // Only cancellation can safely return to its Remove button.
            if (
              !confirmed.current &&
              opener instanceof HTMLElement &&
              opener.isConnected
            ) {
              opener.focus({ preventScroll: true });
              return;
            }
            const remaining =
              target === "all"
                ? null
                : document.querySelector<HTMLElement>(
                    `#jobs-panel [data-task-open]:not([data-task-open="${target}"])`
                  );
            (
              remaining ??
              document.querySelector<HTMLElement>(
                '[id^="jobs-panel-tab-"][aria-selected="true"]'
              )
            )?.focus({ preventScroll: true });
          }}
          className="fixed left-1/2 top-1/2 z-[59] max-h-[90dvh] w-[calc(100vw-1.5rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-surface p-5 shadow-2xl"
        >
          <Alert.Title className="text-base font-semibold">{title}</Alert.Title>
          <Alert.Description className="mt-2 text-sm text-muted">
            {description}
          </Alert.Description>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Alert.Cancel asChild>
              <Button variant="outline">Cancel</Button>
            </Alert.Cancel>
            <Alert.Action asChild>
              <Button
                variant="danger"
                onClick={() => {
                  confirmed.current = true;
                  onConfirm();
                }}
              >
                {confirmLabel}
              </Button>
            </Alert.Action>
          </div>
        </Alert.Content>
      </Alert.Portal>
    </Alert.Root>
  );
}
