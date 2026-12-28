import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { SearchList, Result, ResultGroup } from "./command";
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
        <DialogTitle className="min-h-14 shrink-0 px-3 pb-3 pr-14 pt-3">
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
                  value={label}
                  key={id}
                  keywords={aliases}
                  onSelect={() => close(to)}
                >
                  {label}
                </Result>
              ))}
            </ResultGroup>
          ))}
        </SearchList>
      </DialogContent>
    </Dialog>
  );
}
