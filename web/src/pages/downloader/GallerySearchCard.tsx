import * as React from "react";
import { Loader2, Search } from "lucide-react";
import type { DoujinSource } from "../../lib/api/doujin";
import type { TranslationNotice } from "../../lib/searchTranslation";
import { Button, Card, CardContent, Select } from "../../components/ui";
import { GallerySearchInput } from "../../components/GallerySearchInput";
import { useBufferedDraft } from "./useBufferedDraft";

interface GallerySearchCardProps<Sort extends string> {
  draft: string;
  source: DoujinSource | "unified";
  placeholder: string;
  busy: boolean;
  sort: Sort;
  /** The orderings to offer; a single one shows no sort control. */
  sorts: readonly { value: Sort; label: string }[];
  scopeControl: React.ReactNode;
  translationNotice?: TranslationNotice | null;
  onDraftChange: (next: string) => void;
  onCommit: (raw: string) => void;
  onSortChange: (next: Sort) => void;
}

/** The Discover search box: scope, query, sort and syntax hint, for All sources and for one Doujin Provider. */
function SearchCard<Sort extends string>({
  draft,
  source,
  placeholder,
  busy,
  sort,
  sorts,
  scopeControl,
  translationNotice,
  onDraftChange,
  onCommit,
  onSortChange,
}: GallerySearchCardProps<Sort>) {
  const { value, change, flush } = useBufferedDraft(draft, onDraftChange);
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        {scopeControl}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onCommit(flush());
          }}
          onBlur={() => flush()}
          className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 sm:flex"
        >
          <div className="col-span-2 min-w-0 flex-1">
            <GallerySearchInput
              value={value}
              onChange={change}
              source={source}
              label="Search galleries"
              describedBy="search-hint"
              placeholder={placeholder}
              clearLabel="Clear search input"
              className="h-11"
            />
          </div>
          <Button
            className="h-11 shrink-0 last:col-span-2"
            type="submit"
            disabled={busy || !value.trim()}
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Search className="h-4 w-4" />
            )}{" "}
            Search
          </Button>
          {sorts.length > 1 && (
            <Select
              value={sort}
              onChange={(e) => {
                const chosen = sorts.find((s) => s.value === e.target.value);
                if (chosen) onSortChange(chosen.value);
              }}
              aria-label="Sort results"
              className="h-11 min-w-0 w-full shrink-0 text-sm sm:w-44"
            >
              {sorts.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </Select>
          )}
        </form>
        <p id="search-hint" className="break-words text-xs text-muted">
          Filters: artist:, group:, parody:, character:, language:
          {source === "unified" ? ", tag:, female:, male:" : ""} · “quoted
          phrase” · -exclude
        </p>
        {translationNotice?.query === value &&
          translationNotice.issues.length > 0 && (
            <p
              role="status"
              aria-label="Search query translation"
              className="break-words text-sm text-muted"
            >
              {translationNotice.issues.join(" ")} Review the query, then choose
              Search.
            </p>
          )}
      </CardContent>
    </Card>
  );
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- React.memo drops the sort's type parameter
export const GallerySearchCard = React.memo(SearchCard) as typeof SearchCard;
