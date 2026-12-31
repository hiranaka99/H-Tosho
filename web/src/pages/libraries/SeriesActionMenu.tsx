import * as React from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { seriesPreviewQuery } from "../../lib/libraryPrefetch";
import type { SeriesRow } from "../../lib/api/libraries";
import { seriesActions, type SeriesCommands } from "./seriesActions";
import type { MenuIntent } from "./SeriesContextMenu";
import { shelfFallback } from "../../lib/shelfFocus";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/dropdown-menu";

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
    <DropdownMenu
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DropdownMenuTrigger asChild>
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
      </DropdownMenuTrigger>
      <DropdownMenuContent
        aria-labelledby={undefined}
        aria-label={"Actions for " + row.name}
        align={intent.context ? "start" : "end"}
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
              {separator && <DropdownMenuSeparator />}
              {heading && <DropdownMenuLabel>{heading}</DropdownMenuLabel>}
              <DropdownMenuItem
                disabled={disabled}
                onPointerEnter={prefetch}
                onSelect={() => {
                  close();
                  restore();
                  run();
                }}
                danger={danger}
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
              </DropdownMenuItem>
            </React.Fragment>
          )
        )}
      </DropdownMenuContent>
    </DropdownMenu>,
    card
  );
}
