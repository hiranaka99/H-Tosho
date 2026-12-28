import { useState } from "react";
import { ChevronDown, Check } from "lucide-react";
import type { WatchedGalleryFeed } from "../../../../server/src/contracts/following";
import { PopoverPanel } from "../../components/popover";
import { SearchList, Result } from "../../components/command";
import { Button } from "../../components/ui";
import { SOURCE_LABELS } from "./state";
export default function WatchPicker({
  watches,
  value,
  choose,
}: {
  watches: WatchedGalleryFeed["watches"];
  value: string;
  choose: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const choices = [
    { id: "", name: "All watches" },
    ...watches.map((w) => ({
      id: String(w.id),
      name:
        SOURCE_LABELS[w.source] +
        " · " +
        w.watchLabel +
        (w.removed ? " (removed watch)" : ""),
    })),
  ];
  const counts = new Map<string, number>();
  for (const { name } of choices) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const choice of choices)
    if ((counts.get(choice.name) ?? 0) > 1) choice.name += " #" + choice.id;
  const label =
    choices.find((item) => item.id === value)?.name ?? "All watches";
  return (
    <div className="flex min-w-[9rem] flex-1 flex-col gap-1 text-xs font-medium text-muted lg:max-w-xs">
      Watch
      <PopoverPanel
        label="Choose watch"
        open={open}
        onOpenChange={setOpen}
        trigger={
          <Button
            variant="outline"
            role="combobox"
            aria-label="Filter discoveries by watch"
            aria-description={label}
            className="h-auto min-h-11 justify-between py-1.5"
          >
            <span className="truncate">{label}</span>
            <ChevronDown className="size-4 shrink-0" />
          </Button>
        }
      >
        <div className="flex max-h-[min(22rem,calc(var(--radix-popover-content-available-height)-1.75rem))] flex-col">
          <SearchList
            label="Search watches or providers"
            empty="No matching watches"
          >
            {choices.map(({ id, name }) => (
              <Result
                key={id}
                value={name + " " + id}
                onSelect={() => {
                  setOpen(false);
                  choose(id);
                }}
              >
                <span className="min-w-0 flex-1 break-words">{name}</span>
                {value === id && <Check className="size-4 shrink-0" />}
              </Result>
            ))}
          </SearchList>
        </div>
      </PopoverPanel>
    </div>
  );
}
