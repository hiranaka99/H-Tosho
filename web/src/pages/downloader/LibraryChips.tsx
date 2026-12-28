import { CheckCircle2, Loader2 } from "lucide-react";
import * as React from "react";
import { Button } from "../../components/ui";
import { cn } from "../../lib/utils";

/** The row of libraries a Discover tab draws from. */
export function LibraryChips({
  label,
  caption,
  children,
}: {
  label: string;
  caption: string;
  children: React.ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex min-w-0 flex-wrap items-center gap-2"
    >
      <span className="mr-1 text-xs font-medium text-muted">{caption}</span>
      {children}
    </div>
  );
}

export function LibraryChip({
  name,
  on,
  pending,
  disabled,
  title,
  onToggle,
}: {
  name: string;
  on: boolean;
  pending: boolean;
  disabled: boolean;
  title: string;
  onToggle: () => void;
}) {
  const Icon = pending ? Loader2 : CheckCircle2;
  return (
    <Button
      size="sm"
      variant="outline"
      aria-pressed={on}
      disabled={disabled}
      onClick={onToggle}
      title={title}
      className={cn(
        "h-auto min-h-9 max-w-full py-1.5",
        on
          ? "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15"
          : "text-muted"
      )}
    >
      <Icon
        className={cn(
          "h-3.5 w-3.5 shrink-0",
          pending ? "animate-spin" : !on && "opacity-0"
        )}
        aria-hidden="true"
      />
      <span className="truncate">{name}</span>
    </Button>
  );
}
