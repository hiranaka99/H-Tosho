import type { ComponentProps } from "react";
import { cn } from "../lib/utils";
export function Field({
  className,
  inline,
  ...props
}: ComponentProps<"div"> & { inline?: boolean }) {
  return (
    <div
      className={cn(
        "grid min-w-0 gap-1.5 [&>label]:text-foreground",
        inline && "ui-field-inline",
        className
      )}
      {...props}
    />
  );
}
