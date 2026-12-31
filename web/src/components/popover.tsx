import * as Popover from "@radix-ui/react-popover";
import {
  useRef,
  useEffect,
  type ComponentProps,
  type ReactNode,
  type ReactElement,
} from "react";
import { cn } from "../lib/utils";
export function PopoverPanel({
  trigger,
  children,
  label,
  open,
  onOpenChange,
  inline = false,
  content,
}: {
  trigger: ReactElement;
  children: ReactNode;
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inline?: boolean;
  /** Extra props for the floating panel. */
  content?: ComponentProps<typeof Popover.Content>;
}) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!inline || !open) return undefined;
    const triggerButton = button.current;
    return () => {
      if (document.activeElement === document.body)
        triggerButton?.focus({ preventScroll: true });
    };
  }, [inline, open]);
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange} modal={false}>
      <Popover.Trigger asChild ref={button}>
        {trigger}
      </Popover.Trigger>
      {inline ? (
        open && (
          <div
            className="w-full"
            role="group"
            aria-label={label}
            data-popover=""
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.defaultPrevented) {
                event.preventDefault();
                onOpenChange(false);
              }
            }}
          >
            {children}
          </div>
        )
      ) : (
        <Popover.Portal>
          <Popover.Content
            data-popover=""
            aria-label={label}
            align="end"
            sideOffset={6}
            collisionPadding={10}
            {...content}
            className={cn(
              "z-[55] max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-surface p-3 shadow-lg",
              content?.className
            )}
          >
            {children}
          </Popover.Content>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
}
