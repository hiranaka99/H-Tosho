import type { ReactNode } from "react";
import { Search, X } from "lucide-react";
import { cn } from "../lib/utils";
import { Button } from "./ui";
export function InputGroup({
  children,
  className,
  clearLabel,
  onClear,
  disabled,
  search = true,
}: {
  children: ReactNode;
  className?: string;
  clearLabel?: string;
  onClear?: () => void;
  disabled?: boolean;
  search?: boolean;
}) {
  return (
    <div
      className={cn(
        "ui-input-group relative flex min-w-0 items-center rounded-lg bg-surface-2 inset-ring inset-ring-border-2 transition-colors focus-within:bg-surface",
        className
      )}
    >
      {search && (
        <Search aria-hidden className="ml-3 size-4 shrink-0 text-muted" />
      )}
      {children}
      {onClear && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="shrink-0"
          disabled={disabled}
          aria-label={clearLabel}
          onClick={(event) => {
            const input =
              event.currentTarget.parentElement?.querySelector("input");
            onClear();
            input?.focus();
          }}
        >
          <X className="size-4" />
        </Button>
      )}
    </div>
  );
}
