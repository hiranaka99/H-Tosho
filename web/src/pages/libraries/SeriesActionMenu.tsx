import * as React from "react";
import { createPortal } from "react-dom";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useQueryClient } from "@tanstack/react-query";
import { seriesPreviewQuery } from "../../lib/libraryPrefetch";
import type { SeriesRow } from "../../lib/api/libraries";
import { seriesActions, type SeriesCommands } from "./seriesActions";
import type { MenuIntent } from "./SeriesContextMenu";
import { shelfFallback } from "../../lib/shelfFocus";
import { cn } from "../../lib/utils";

export default function SeriesActionMenu({
  intent,
  row,
  galleries,
  deleteDisabled,
  commands,
  close,
}: {
  intent: MenuIntent;
  row: SeriesRow;
  galleries: boolean;
  deleteDisabled: boolean;
  commands: SeriesCommands;
  close: () => void;
}) {
  const qc = useQueryClient();
  const { opener, point, last } = intent;
  const entered = React.useRef(false);
  const [fallback] = React.useState(() => shelfFallback(opener));
  const card = opener.parentElement;
  if (!card) return null;
  const actions = seriesActions(
    row,
    galleries,
    deleteDisabled,
    commands,
    () => void qc.prefetchQuery(seriesPreviewQuery(row.id))
  );

  const restore = () => opener.focus({ preventScroll: true });
  // Only the active menu mounts a positioning anchor. The real button stays
  // mounted and owns focus, including across cold imports and confirmation flows.
  return createPortal(
    <Menu.Root
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Menu.Trigger asChild>
        <span
          tabIndex={-1}
          aria-hidden="true"
          className="pointer-events-none absolute"
          style={
            point
              ? { left: point.x, top: point.y }
              : intent.context
                ? { left: 12, top: 24 }
                : { right: 8, top: 50 }
          }
        />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          aria-labelledby={undefined}
          aria-label={"Actions for " + row.name}
          loop
          sideOffset={4}
          align={intent.context ? "start" : "end"}
          collisionPadding={10}
          onFocus={(event) => {
            if (entered.current || event.currentTarget !== event.target) return;
            entered.current = true;
            const items = event.currentTarget.querySelectorAll<HTMLElement>(
              '[role="menuitem"]:not([data-disabled])'
            );
            items[last ? items.length - 1 : 0]?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={restore}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            fallback?.();
          }}
          onInteractOutside={(event) => {
            if (event.target instanceof Node && opener.contains(event.target))
              event.preventDefault();
          }}
          className="z-[55] max-h-[var(--radix-dropdown-menu-content-available-height)] w-56 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-md border border-border bg-surface p-1 text-foreground shadow-lg"
        >
          {actions.map(
            ({
              label,
              heading,
              separator,
              danger,
              disabled,
              icon: Icon,
              run,
              prefetch,
            }) => (
              <React.Fragment key={label}>
                {separator && (
                  <Menu.Separator className="mx-1 my-1 h-px bg-border" />
                )}
                {heading && (
                  <Menu.Label className="px-3 py-1 text-xs font-medium text-muted">
                    {heading}
                  </Menu.Label>
                )}
                <Menu.Item
                  disabled={disabled}
                  onPointerEnter={prefetch}
                  onSelect={() => {
                    close();
                    restore();
                    run();
                  }}
                  className={cn(
                    "flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-3 py-1.5 text-sm outline-none data-highlighted:bg-surface-2 data-disabled:cursor-default data-disabled:opacity-50 max-lg:min-h-11 pointer-coarse:min-h-11",
                    danger && "text-danger"
                  )}
                >
                  {typeof Icon === "string" ? (
                    <img
                      src={"/" + Icon}
                      alt=""
                      className="size-5 rounded object-contain"
                    />
                  ) : (
                    <Icon aria-hidden className="size-4" />
                  )}
                  {label}
                </Menu.Item>
              </React.Fragment>
            )
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>,
    card
  );
}
