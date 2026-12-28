import type { ComponentProps } from "react";
import { cn } from "../lib/utils";
export function Item({ className, ...props }: ComponentProps<"li">) {
  return (
    <li
      className={cn(
        "min-w-0 py-3 transition-colors focus-within:bg-primary/5",
        className
      )}
      {...props}
    />
  );
}
