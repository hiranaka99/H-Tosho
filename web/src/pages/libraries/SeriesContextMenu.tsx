import type { KeyboardEvent, MouseEvent } from "react";
export interface MenuIntent {
  id: number;
  opener: HTMLButtonElement;
  context?: boolean;
  last?: boolean;
  point?: { x: number; y: number };
}
// Capture the first gesture before the dropdown chunk is available. A Radix
// ContextMenu.Trigger mounted afterwards would miss it and also own long press.
export function coverMenu(id: number, open: (intent: MenuIntent) => void) {
  return {
    onContextMenu(event: MouseEvent<HTMLButtonElement>) {
      const pointer =
        event.nativeEvent instanceof PointerEvent
          ? event.nativeEvent
          : undefined;
      if (
        pointer?.pointerType === "touch" ||
        (!pointer?.pointerType &&
          window.matchMedia("(pointer: coarse)").matches) ||
        !window.getSelection()?.isCollapsed ||
        event.defaultPrevented
      )
        return;
      event.preventDefault();
      const rect = event.currentTarget.parentElement?.getBoundingClientRect();
      open({
        id,
        context: true,
        opener: event.currentTarget,
        point:
          rect && (event.clientX || event.clientY)
            ? { x: event.clientX - rect.left, y: event.clientY - rect.top }
            : undefined,
      });
    },
    onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      if (
        event.key !== "ContextMenu" &&
        !(event.shiftKey && event.key === "F10")
      )
        return;
      event.preventDefault();
      open({ id, context: true, opener: event.currentTarget });
    },
  };
}
