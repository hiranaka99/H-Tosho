import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Plus } from "lucide-react";
import type { DoujinSource } from "../../lib/api/doujin";
import { addWatchedSearch } from "../../lib/api/following";
import { queryKeys } from "../../lib/queryKeys";
import { notifyError } from "../../lib/toast";
import { eventElement } from "../../lib/utils";
import { Button, Select } from "../../components/ui";
import { GallerySearchInput } from "../../components/GallerySearchInput";
import { PopoverPanel } from "../../components/popover";
import {
  switchProviderSearch,
  type TranslationNotice,
} from "../../lib/searchTranslation";
import { watchRulesFor } from "../../../../server/src/contracts/watchRules";
import { useWatchAccountReason } from "../../lib/useEhentaiAccount";
import { WatchableSourceOptions } from "./WatchableSourceOptions";
import { WATCHABLE_DOUJIN_SOURCES } from "../../../../server/src/contracts/doujinProviders/index";
import { isDoujinSource } from "../../../../server/src/contracts/doujin";

/** Unsent add-watch draft, kept across closing and reopening the form. */
let watchDraft: { source: DoujinSource; query: string } = {
  source: WATCHABLE_DOUJIN_SOURCES[0],
  query: "",
};

function AddWatchForm() {
  const qc = useQueryClient();
  const [source, setSource] = React.useState<DoujinSource>(watchDraft.source);
  const [query, setQuery] = React.useState(watchDraft.query);
  // The popover unmounts the form when closed; an unsent watch draft survives that.
  React.useEffect(() => {
    watchDraft = { source, query };
  }, [source, query]);
  const [watchTranslationNotice, setWatchTranslationNotice] =
    React.useState<TranslationNotice | null>(null);
  const [adding, setAdding] = React.useState(false);
  const watchQueryId = React.useId();
  const accountReasonId = React.useId();
  const requestLimitsId = React.useId();
  const accountReason = useWatchAccountReason([source])(source);
  const { requestLimitWarning } = watchRulesFor(source);

  function switchWatchSource(next: DoujinSource) {
    if (next === source) return;
    const translated = switchProviderSearch(
      { query, searchKey: null, sort: "default" },
      source,
      next
    );
    setQuery(translated.search.query);
    setWatchTranslationNotice({
      query: translated.search.query,
      issues: translated.issues,
    });
    setSource(next);
  }

  async function add() {
    const q = query.trim();
    if (!q || adding || accountReason) return;
    setAdding(true);
    try {
      await addWatchedSearch(source, q);
      setQuery("");
      void qc.invalidateQueries({ queryKey: queryKeys.watchedSearches() });
    } catch (e) {
      notifyError("Could not add watch")(e);
    } finally {
      setAdding(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <form
        className="grid grid-cols-1 gap-3 sm:grid-cols-[8rem_minmax(0,1fr)]"
        aria-label="Add a watched search"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
          Source
          <Select
            aria-label="Watched search source"
            value={source}
            onChange={(e) => {
              const chosen = e.target.value;
              if (isDoujinSource(chosen)) switchWatchSource(chosen);
            }}
            disabled={adding}
            className="h-11"
          >
            <WatchableSourceOptions />
          </Select>
        </label>
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={watchQueryId} className="text-xs text-muted">
            Query
          </label>
          <GallerySearchInput
            id={watchQueryId}
            value={query}
            onChange={setQuery}
            source={source}
            label="Watched search query"
            placeholder="Artist, tag, or search query"
            clearLabel="Clear watched search query"
            disabled={adding}
            className="h-11"
          />
        </div>
        <Button
          size="sm"
          className="h-11 sm:col-span-2"
          type="submit"
          disabled={adding || !!accountReason || !query.trim()}
          aria-describedby={
            [
              requestLimitWarning && requestLimitsId,
              accountReason && accountReasonId,
            ]
              .filter(Boolean)
              .join(" ") || undefined
          }
        >
          {adding ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Plus className="h-3.5 w-3.5" />
          )}{" "}
          Add watch
        </Button>
      </form>
      {requestLimitWarning && (
        <p id={requestLimitsId} className="break-words text-sm text-muted">
          {requestLimitWarning}
        </p>
      )}
      {accountReason && (
        <p id={accountReasonId} className="break-words text-sm text-warning">
          {accountReason}
        </p>
      )}
      {watchTranslationNotice?.query === query &&
        watchTranslationNotice.issues.length > 0 && (
          <p
            role="status"
            aria-label="Watch query translation"
            className="break-words text-sm text-muted"
          >
            {watchTranslationNotice.issues.join(" ")} Review the query before
            adding the watch.
          </p>
        )}
    </div>
  );
}

/** The Watches view's primary action. It stays open after an add, for the next one. */
export default function AddWatch({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <PopoverPanel
      label="Add watch"
      open={open}
      onOpenChange={onOpenChange}
      trigger={
        <Button size="sm" className="ml-auto h-11 max-sm:w-full">
          <Plus aria-hidden="true" className="h-3.5 w-3.5" />
          Add watch
        </Button>
      }
      content={{
        // Suggestions extend past the panel instead of scrolling inside it.
        className: "max-h-none w-[26rem] overflow-visible",
        onOpenAutoFocus: (event) => {
          event.preventDefault();
          eventElement(event.target)
            ?.querySelector<HTMLElement>('input[role="combobox"]')
            ?.focus();
        },
        // Escape first closes an open suggestion list; only then the panel.
        onEscapeKeyDown: (event) => {
          if (
            eventElement(event.target)?.closest(
              '[role="combobox"][aria-expanded="true"]'
            )
          )
            event.preventDefault();
        },
        onInteractOutside: (event) => {
          if (eventElement(event.target)?.closest("[data-toast]"))
            event.preventDefault();
        },
      }}
    >
      <AddWatchForm />
    </PopoverPanel>
  );
}
