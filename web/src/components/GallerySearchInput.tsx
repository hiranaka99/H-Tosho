import * as React from "react";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Search, X } from "lucide-react";
import { api, type DoujinSource, type DoujinSuggestion } from "../lib/api";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { useDepsChanged } from "../lib/useDepsChanged";
import { Input, Spinner } from "./ui";

/** Typing must pause this long before an unanswered term is looked up. */
const SUGGESTION_DEBOUNCE_MS = 200;
/** Answers stay fresh this long, so backspaces and refocuses reuse them. */
const SUGGESTION_STALE_MS = 5 * 60_000;
const NO_SUGGESTIONS: DoujinSuggestion[] = [];

type SuggestionKey = ReturnType<
  typeof queryKeys.doujinSuggestions<DoujinSource | "unified">
>;

/** The same source, with one lookup a prefix of the other (typing or backspacing). */
function sameTerm(previous: readonly unknown[], next: SuggestionKey) {
  const [, source, lookup] = previous;
  return (
    source === next[1] &&
    typeof lookup === "string" &&
    (lookup.startsWith(next[2]) || next[2].startsWith(lookup))
  );
}

/** Whitespace inside quoted filters belongs to the same search term. */
function activeTermBounds(full: string, caret: number) {
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < full.length; index++) {
    const char = full[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      if (index >= caret) return { start, end: index };
      start = index + 1;
    } else if (char === '"') quoted = !quoted;
  }
  return { start, end: full.length };
}

/**
 * Debounced, cached suggestions for the active term (`null` when the term is
 * too short to look up). `loading` holds while the debounce or lookup runs.
 */
function useSuggestions(termKey: SuggestionKey | null, active: boolean) {
  const queryClient = useQueryClient();
  const termHash = termKey && hashKey(termKey);
  // A term answered in the last few minutes skips the debounce, as does an
  // empty term; anything else waits for typing to pause.
  const cached =
    termKey &&
    queryClient.getQueryCache().find({ queryKey: termKey, exact: true });
  const immediate =
    !termKey ||
    (cached?.state.data !== undefined &&
      !cached.isStaleByTime(SUGGESTION_STALE_MS));
  const [settledKey, setSettledKey] = React.useState(termKey);
  const settledHash = settledKey && hashKey(settledKey);
  if (immediate && settledHash !== termHash) setSettledKey(termKey);
  React.useEffect(() => {
    if (settledHash === termHash) return undefined;
    const timer = window.setTimeout(
      () => setSettledKey(termKey),
      SUGGESTION_DEBOUNCE_MS
    );
    return () => window.clearTimeout(timer);
  }, [termKey, termHash, settledHash]);
  const lookupKey = immediate ? termKey : settledKey;

  const query = useQuery({
    queryKey: lookupKey ?? queryKeys.doujinSuggestions("unified", "", null),
    queryFn: async ({
      queryKey: [, keySource, keyLookup, keyContext],
      signal,
    }) => {
      const result = await api.doujinSuggestions(
        keySource,
        keyLookup,
        keyContext ?? undefined,
        signal
      );
      return Array.isArray(result) ? result : NO_SUGGESTIONS;
    },
    enabled: active && lookupKey !== null,
    staleTime: SUGGESTION_STALE_MS,
    retry: false,
    // The list for a longer or shorter form of the same term stays up until
    // this term's answer arrives, so the dropdown neither empties nor jumps.
    placeholderData: (previous, previousQuery) =>
      lookupKey && previousQuery && sameTerm(previousQuery.queryKey, lookupKey)
        ? previous
        : undefined,
  });
  const suggestions =
    active && lookupKey ? (query.data ?? NO_SUGGESTIONS) : NO_SUGGESTIONS;
  const loading =
    active &&
    termHash !== null &&
    (termHash !== (lookupKey && hashKey(lookupKey)) || query.isFetching);
  return { suggestions, loading };
}

interface GallerySearchInputProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  source: DoujinSource | "unified";
  label: string;
  placeholder: string;
  clearLabel: string;
  disabled?: boolean;
  className?: string;
  describedBy?: string;
}

/** Shared by gallery search and watched queries; Enter selects or submits the form. */
export function GallerySearchInput({
  id,
  value,
  onChange,
  source,
  label,
  placeholder,
  clearLabel,
  disabled = false,
  className,
  describedBy,
}: GallerySearchInputProps) {
  const generatedId = React.useId();
  const listId = `${generatedId}-suggestions`;
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [focused, setFocused] = React.useState(false);
  const [closed, setClosed] = React.useState(false);
  const [caret, setCaret] = React.useState(value.length);
  const [highlight, setHighlight] = React.useState(-1);
  // React's onSelect misses programmatic caret moves (setSelectionRange), which
  // fire only the native select event; the active term follows the caret.
  React.useEffect(() => {
    const input = inputRef.current;
    if (!input) return undefined;
    const updateCaret = () =>
      setCaret(input.selectionStart ?? input.value.length);
    input.addEventListener("select", updateCaret);
    return () => input.removeEventListener("select", updateCaret);
  }, []);
  const position = Math.min(caret, value.length);
  const bounds = activeTermBounds(value, position);
  let seed = value.slice(bounds.start, position);
  if (seed.includes(":")) seed = seed.slice(seed.indexOf(":") + 1);
  seed = seed.replace(/^[\s"']+|[\s"']+$/g, "");
  const lookup = value.slice(bounds.start, position).replace(/^[-–—]/, "");
  const context =
    source === "hitomi" && /^(?:sort|order)by(?:key|direction)?:/i.test(lookup)
      ? value
      : undefined;

  const worthLookingUp =
    source === "hitomi" ? !!lookup : seed.length >= 2 || lookup.includes(":");
  const termKey = React.useMemo(
    () =>
      worthLookingUp
        ? queryKeys.doujinSuggestions(source, lookup, context ?? null)
        : null,
    [worthLookingUp, source, lookup, context]
  );
  const active = focused && !closed && !disabled;
  const { suggestions, loading } = useSuggestions(termKey, active);
  // A new term or a new list starts without a highlighted option.
  const listChanged = useDepsChanged([
    source,
    lookup,
    context,
    focused,
    closed,
    disabled,
    suggestions,
  ]);
  if (listChanged && highlight !== -1) setHighlight(-1);

  const showDropdown = active && (loading || suggestions.length > 0);
  function selectSuggestion(suggestion: DoujinSuggestion) {
    const input = inputRef.current;
    const full = input?.value ?? value;
    const currentCaret = input?.selectionStart ?? full.length;
    const { start, end } = activeTermBounds(full, currentCaret);
    const fragment = suggestion.filter ?? suggestion.name;
    const filter =
      /^[-–—]/.test(full.slice(start, end)) && !fragment.startsWith("-")
        ? `-${fragment}`
        : fragment;
    const suffix = full.slice(end);
    const nextCaret = start + filter.length + (suffix ? 0 : 1);
    onChange(full.slice(0, start) + filter + suffix + (suffix ? "" : " "));
    setClosed(true);
    setCaret(nextCaret);
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(nextCaret, nextCaret);
    });
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (
      showDropdown &&
      suggestions.length &&
      (event.key === "ArrowDown" || event.key === "ArrowUp")
    ) {
      event.preventDefault();
      setHighlight((current) =>
        event.key === "ArrowDown"
          ? Math.min(suggestions.length - 1, current + 1)
          : current <= 0
            ? suggestions.length - 1
            : current - 1
      );
    } else if (
      showDropdown &&
      event.key === "Enter" &&
      highlight >= 0 &&
      suggestions[highlight]
    ) {
      event.preventDefault();
      selectSuggestion(suggestions[highlight]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setClosed(true);
      setHighlight(-1);
    }
  }

  return (
    <div className="relative min-w-0 flex-1">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
      />
      <Input
        ref={inputRef}
        id={id ?? generatedId}
        role="combobox"
        aria-label={label}
        aria-describedby={describedBy}
        aria-autocomplete="list"
        aria-expanded={showDropdown}
        aria-controls={listId}
        aria-activedescendant={
          showDropdown && highlight >= 0 ? `${listId}-${highlight}` : undefined
        }
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        onChange={(event) => {
          onChange(event.target.value);
          setCaret(event.target.selectionStart ?? event.target.value.length);
          setClosed(false);
        }}
        onSelect={(event) =>
          setCaret(event.currentTarget.selectionStart ?? value.length)
        }
        onClick={(event) =>
          setCaret(event.currentTarget.selectionStart ?? value.length)
        }
        onKeyUp={(event) =>
          setCaret(event.currentTarget.selectionStart ?? value.length)
        }
        onKeyDown={onKeyDown}
        onFocus={() => {
          setFocused(true);
          setClosed(false);
        }}
        onBlur={() => {
          setFocused(false);
          setHighlight(-1);
        }}
        className={cn("shrink-0 pl-9 pr-11", className)}
      />
      {value && (
        <button
          type="button"
          disabled={disabled}
          aria-label={clearLabel}
          onClick={() => {
            onChange("");
            setCaret(0);
            setClosed(false);
            inputRef.current?.focus();
          }}
          className="ui-button-icon absolute right-0 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded text-muted hover:text-foreground disabled:opacity-50"
        >
          <X className="h-4 w-4" />
        </button>
      )}
      {showDropdown && (
        <div
          id={listId}
          role="listbox"
          aria-label={`${label} suggestions`}
          className="absolute left-0 right-0 top-full z-50 mt-1 origin-top animate-scale-in overflow-hidden rounded-md border border-border bg-surface shadow-lg"
        >
          {loading && !suggestions.length ? (
            <div
              role="status"
              className="flex items-center gap-2 px-3 py-2 text-sm text-muted"
            >
              <Spinner />
              Searching tags…
            </div>
          ) : (
            <div className="max-h-80 overflow-y-auto py-1">
              {suggestions.map((suggestion, index) => (
                <button
                  key={`${suggestion.type}-${suggestion.name}`}
                  type="button"
                  tabIndex={-1}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === highlight}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectSuggestion(suggestion)}
                  onPointerMove={(event) => {
                    if (event.pointerType === "mouse") setHighlight(index);
                  }}
                  className={cn(
                    "flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm",
                    index === highlight ? "bg-surface-2" : "hover:bg-surface-2"
                  )}
                >
                  <span
                    className={
                      "shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-2xs font-semibold uppercase tracking-wide text-muted"
                    }
                  >
                    {suggestion.type}
                  </span>
                  <span className="min-w-0 truncate">{suggestion.name}</span>
                  {typeof suggestion.count === "number" && (
                    <span className="text-xs text-muted">
                      {suggestion.count}
                    </span>
                  )}
                  <ArrowRight className="ml-auto h-3.5 w-3.5 shrink-0 text-muted" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
