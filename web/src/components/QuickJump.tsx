import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { SearchList, Result, ResultGroup } from "./command";
import { CornerDownLeft } from "lucide-react";
import { Kbd } from "./kbd";
import { destinations } from "../lib/quickJump";
export default function QuickJump({
  galleries,
  close,
}: {
  galleries: boolean;
  close: (to?: string) => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        className="flex max-h-[75dvh] max-w-lg flex-col p-2 sm:max-h-[75dvh]"
        onKeyDown={(event) => {
          if (
            (event.ctrlKey || event.metaKey) &&
            event.key.toLowerCase() === "s"
          )
            event.preventDefault();
          event.stopPropagation();
        }}
      >
        <DialogTitle className="flex min-h-12 shrink-0 items-center px-3 pr-14 sm:min-h-14">
          Quick jump
        </DialogTitle>
        <SearchList
          label="Search pages and settings"
          empty="No destinations found. Try a page or setting."
        >
          {Object.entries(destinations(galleries)).map(([group, items]) => (
            <ResultGroup key={group} heading={group}>
              {items.map(({ id, label, aliases, to }) => (
                <Result
                  className="group gap-2"
                  value={label}
                  key={id}
                  keywords={aliases}
                  onSelect={() => close(to)}
                >
                  {label}
                  <CornerDownLeft
                    aria-hidden
                    className="ml-auto size-4 shrink-0 opacity-0 group-aria-selected:opacity-100"
                  />
                </Result>
              ))}
            </ResultGroup>
          ))}
        </SearchList>
        <div
          aria-hidden
          className="mx-1 mt-1 hidden shrink-0 items-center gap-4 border-t border-border px-2 pt-3 pb-1 text-xs text-muted lg:flex pointer-coarse:hidden"
        >
          <span>
            <Kbd>↑</Kbd> <Kbd>↓</Kbd> Navigate
          </span>
          <span>
            <Kbd>Enter</Kbd> Open
          </span>
          <span>
            <Kbd>Esc</Kbd> Close
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
