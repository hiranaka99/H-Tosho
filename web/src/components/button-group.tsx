import type { ComponentProps } from "react";
import { cn } from "../lib/utils";

export function ButtonGroup({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      role="group"
      className={cn(
        "ui-button-group inline-flex max-w-full items-stretch rounded-lg",
        className
      )}
      {...props}
    />
  );
}

/** Keep the shared edges on one line, even with long labels or large counts. */
export function FilterButtonGroup({
  className,
  ...props
}: ComponentProps<"div">) {
  return (
    <ButtonGroup
      className={cn(
        "shrink-0 overflow-x-auto overscroll-x-contain max-sm:w-full",
        className
      )}
      {...props}
    />
  );
}

export function FilterButton({
  label,
  compactLabel,
  count,
  active,
  onClick,
  title,
}: {
  label: string;
  compactLabel?: string;
  count: number;
  active: boolean;
  onClick: () => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      aria-label={`${label} ${count}`}
      aria-pressed={active}
      title={title}
      onClick={onClick}
      className={cn(
        "inline-flex min-h-9 min-w-11 shrink-0 flex-col items-center justify-center rounded-lg px-1 text-xs font-medium transition-colors duration-150 focus-visible:-outline-offset-2 max-sm:grow sm:flex-row sm:gap-2 sm:px-3",
        active
          ? "bg-primary/10 text-primary-hover"
          : "bg-surface text-muted hover:bg-surface-2 hover:text-foreground"
      )}
    >
      {compactLabel ? (
        <>
          <span className="hidden min-[350px]:inline">{label}</span>
          <span className="min-[350px]:hidden">{compactLabel}</span>
        </>
      ) : (
        label
      )}{" "}
      <span className="font-semibold tabular-nums">{count}</span>
    </button>
  );
}
