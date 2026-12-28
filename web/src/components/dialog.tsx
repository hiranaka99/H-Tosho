// Radix-backed primitives live outside ui.tsx so @radix-ui stays out of the startup bundle.
import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X, AlertTriangle, CheckCircle2 } from "lucide-react";
import { cn, eventElement } from "../lib/utils";
import { shelfFallback } from "../lib/shelfFocus";
import { Button, Spinner } from "./ui";

export const Dialog = DialogPrimitive.Root;

type DialogContentProps = React.ComponentProps<typeof DialogPrimitive.Content>;

export function DialogContent(props: DialogContentProps) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="dialog-overlay fixed inset-0 z-50 bg-black/50" />
      <DialogPanel {...props} />
    </DialogPrimitive.Portal>
  );
}

/** Full-height trailing panel. Keep scrolling in the body so Close and the heading stay reachable. */
export function SheetContent({ className, ...props }: DialogContentProps) {
  return (
    <DialogContent
      className={cn(
        "sheet-content left-auto right-0 top-0 flex h-dvh max-h-dvh w-full translate-x-0 translate-y-0 flex-col rounded-none border-y-0 border-r-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] sm:max-h-dvh sm:w-full",
        className
      )}
      {...props}
    />
  );
}
/** Mounts anew on each opening, so it sees what had focus just before. */
function DialogPanel({
  children,
  className,
  onPointerDownOutside,
  onCloseAutoFocus,
  ...props
}: DialogContentProps) {
  // Radix hands focus back only to a DialogTrigger; most dialogs open without one.
  const [opener] = React.useState(() =>
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
      ? document.activeElement
      : null
  );
  const [fallback] = React.useState(() => shelfFallback(opener));
  return (
    <DialogPrimitive.Content
      className={cn(
        "dialog-content fixed left-1/2 top-1/2 z-50 w-[calc(100vw-1rem)] max-w-5xl -translate-x-1/2 -translate-y-1/2 sm:w-[calc(100vw-1.5rem)]",
        "max-h-[calc(100dvh-1rem)] overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl sm:max-h-[calc(100dvh-1.5rem)]",
        className
      )}
      {...props}
      onPointerDownOutside={(event) => {
        if (eventElement(event.target)?.closest("[data-toast]")) {
          event.preventDefault();
          return;
        }
        onPointerDownOutside?.(event);
      }}
      onCloseAutoFocus={(event) => {
        onCloseAutoFocus?.(event);
        if (event.defaultPrevented) return;
        if (!opener?.isConnected) {
          if (fallback) {
            event.preventDefault();
            fallback();
          }
          return;
        }
        event.preventDefault();
        // The page may already have moved focus on, as after a dismissal.
        if (document.activeElement === document.body) opener.focus();
      }}
    >
      {children}
      <DialogPrimitive.Close
        aria-label="Close dialog"
        className="ui-button ui-button-icon absolute right-2 top-2 z-10 sm:right-3 sm:top-3 flex h-9 w-9 items-center justify-center rounded-lg bg-surface text-muted hover:bg-surface-2 hover:text-foreground"
      >
        <X className="h-4 w-4" />
      </DialogPrimitive.Close>
    </DialogPrimitive.Content>
  );
}

export const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-base font-semibold tracking-tight", className)}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

export const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-pretty text-sm text-muted", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export function ConfirmDialog({
  open,
  title,
  description,
  details,
  confirmLabel,
  confirmDisabled = false,
  danger = false,
  pending = false,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  title: string;
  description: string;
  details?: React.ReactNode;
  confirmLabel: string;
  confirmDisabled?: boolean;
  danger?: boolean;
  pending?: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-w-md flex-col">
        {/* The text scrolls when it does not fit; the buttons always show. */}
        <div className="min-h-0 overflow-y-auto p-4 pb-0 pr-14 sm:p-5 sm:pb-0 sm:pr-16">
          <div className="flex items-start gap-3">
            <div
              className={cn(
                "flex h-9 w-9 shrink-0 items-center justify-center rounded-full",
                danger
                  ? "bg-danger/15 text-danger"
                  : "bg-primary/15 text-primary"
              )}
            >
              {danger ? (
                <AlertTriangle className="h-4 w-4" />
              ) : (
                <CheckCircle2 className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0">
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription className="mt-1">
                {description}
              </DialogDescription>
              {details ? (
                <div className="mt-2 flex min-w-0 flex-col gap-2 text-sm text-muted">
                  {details}
                </div>
              ) : null}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2 p-4 sm:p-5">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={pending}
          >
            Cancel
          </Button>
          <Button
            variant={danger ? "danger" : "default"}
            onClick={onConfirm}
            disabled={pending || confirmDisabled}
          >
            {pending && <Spinner />} {confirmLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
