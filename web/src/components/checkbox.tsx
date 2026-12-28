import type { ComponentProps } from "react";
import { cn } from "../lib/utils";
/** Native values, form submission and fieldset disabling remain authoritative. */
export function Checkbox({
  className,
  ...props
}: Omit<ComponentProps<"input">, "type">) {
  return (
    <input
      type="checkbox"
      className={cn(
        "size-4 shrink-0 cursor-pointer accent-primary-button disabled:cursor-default",
        className
      )}
      {...props}
    />
  );
}
