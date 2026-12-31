import type { ComponentProps } from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { cn } from "../lib/utils";

export const DropdownMenu = Menu.Root;
export const DropdownMenuTrigger = Menu.Trigger;

export function DropdownMenuContent({
  className,
  ...props
}: ComponentProps<typeof Menu.Content>) {
  return (
    <Menu.Portal>
      <Menu.Content
        loop
        sideOffset={4}
        align="end"
        collisionPadding={10}
        className={cn(
          "z-[55] max-h-[var(--radix-dropdown-menu-content-available-height)] w-56 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-md border border-border bg-surface p-1 text-foreground shadow-lg",
          className
        )}
        {...props}
      />
    </Menu.Portal>
  );
}
export function DropdownMenuItem({
  danger,
  className,
  ...props
}: ComponentProps<typeof Menu.Item> & { danger?: boolean }) {
  return (
    <Menu.Item
      className={cn(
        "flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-3 py-1.5 text-sm outline-none data-highlighted:bg-surface-2 data-disabled:cursor-default data-disabled:opacity-50 max-lg:min-h-11 pointer-coarse:min-h-11",
        danger && "text-danger",
        className
      )}
      {...props}
    />
  );
}
export function DropdownMenuSeparator() {
  return <Menu.Separator className="mx-1 my-1 h-px bg-border" />;
}
export function DropdownMenuLabel(props: ComponentProps<typeof Menu.Label>) {
  return (
    <Menu.Label
      className="px-3 py-1 text-xs font-medium text-muted"
      {...props}
    />
  );
}
