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
