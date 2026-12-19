import * as React from "react";
import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "react-router";
import { ChevronDown, Plus, UserPlus, X } from "lucide-react";
import {
  dismissSuggestedFollow,
  followSuggestedArtist,
  removeWatchedSearch,
  suggestedFollows,
  type SuggestedFollow,
} from "../../lib/api/following";
import { toast } from "../../lib/toast";
import { Button } from "../../components/ui";
import { SourceBadge } from "./GalleryCard";
import { useWatchAccountReason } from "../../lib/useEhentaiAccount";
import { errorMessage } from "../../lib/utils";
import type { SearchScope } from "./state";
import { queryKeys } from "../../lib/queryKeys";
import { addCachedWatch, removeCachedWatch } from "./watchCache";

type SuggestionsReply = { items: SuggestedFollow[] };
const noop = () => {};

/** Hides a suggestion from the cached list; the returned function puts it back where it was. */
function hideSuggestion(qc: QueryClient, artist: string): () => void {
  const items =
    qc.getQueryData<SuggestionsReply>(queryKeys.suggestedFollows())?.items ??
    [];
  const index = items.findIndex((item) => item.artist === artist);
  if (index < 0) return noop;
  const hidden = items[index];
  qc.setQueryData<SuggestionsReply>(
    queryKeys.suggestedFollows(),
    (current) =>
      current && {
        ...current,
        items: current.items.filter((item) => item.artist !== artist),
      }
  );
  return () =>
    qc.setQueryData<SuggestionsReply>(
      queryKeys.suggestedFollows(),
      (current) =>
        current && !current.items.some((item) => item.artist === artist)
          ? { ...current, items: current.items.toSpliced(index, 0, hidden) }
          : current
    );
}

function evidence(item: SuggestedFollow): string {
  const parts = [
    item.downloads
      ? `${item.downloads} ${item.downloads === 1 ? "gallery" : "galleries"} downloaded`
      : "",
    item.liked
      ? `${item.liked} liked ${item.liked === 1 ? "pick" : "picks"}`
      : "",
  ].filter(Boolean);
  return parts.join(" · ");
}

/**
 * Artists the user keeps collecting but does not follow yet. Following creates
 * an ordinary watch (its first check seeds silently); nothing is downloaded.
 */
export function SuggestedFollows({
  searchScopes,
  onSearch,
  restoreScrollTop,
}: {
  searchScopes: readonly { id: SearchScope; label: string }[];
  onSearch: (link: HTMLAnchorElement) => void;
  restoreScrollTop: number | undefined;
}) {
  const qc = useQueryClient();
  const suggestions = useQuery({
    queryKey: queryKeys.suggestedFollows(),
    queryFn: suggestedFollows,
    staleTime: 60_000,
  });
  const inFlight = React.useRef(0);
  const items = suggestions.data?.items ?? [];
  // The server offers a source that needs the E-Hentai account only while one
  // is saved; a suggestion fetched before the account was removed says why it
  // can't be followed.
  const accountReason = useWatchAccountReason(items.map((item) => item.source));
  const reasonId = React.useId();
  const sectionRef = React.useRef<HTMLElement>(null);
  const hasItems = items.length > 0;
  React.useLayoutEffect(() => {
    const main = sectionRef.current?.closest("main");
    if (!hasItems || restoreScrollTop === undefined || !main) return undefined;
    const restore = () =>
      main.scrollTo({ top: restoreScrollTop, behavior: "instant" });
    restore();
    // Scrolling into the feed replaces intrinsic card estimates with measured
    // heights. Reapply the saved offset after that first layout and anchoring.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(restore);
    });
    return () => cancelAnimationFrame(frame);
  }, [hasItems, restoreScrollTop]);
  if (!items.length) return null;

  /**
   * Applies `change` to the cached suggestions and watch list at once, then
   * sends `request`. A failure undoes the change and says why; once the last
   * action in flight settles, suggestions are read again so the list agrees
   * with the server (the watch list is trusted as written).
   */
  const act = async <T,>(
    change: () => () => void,
    request: () => Promise<T>,
    failureTitle: string
  ): Promise<T | undefined> => {
    inFlight.current++;
    // A read already under way would answer with the list from before this
    // action and overwrite it.
    await Promise.all([
      qc.cancelQueries({ queryKey: queryKeys.suggestedFollows() }),
      qc.cancelQueries({ queryKey: queryKeys.watchedSearches() }),
    ]);
    const undo = change();
    try {
      return await request();
    } catch (error) {
      undo();
      toast({
        tone: "danger",
        title: failureTitle,
        description: errorMessage(error),
      });
      return undefined;
    } finally {
      // Reading while another action is still in flight could bring back a
      // suggestion that action hid; the last one to settle reads for all.
      if (--inFlight.current === 0)
        void qc.invalidateQueries({ queryKey: queryKeys.suggestedFollows() });
    }
  };
  const follow = async (item: SuggestedFollow) => {
    let restore = noop;
    const watch = await act(
      () => (restore = hideSuggestion(qc, item.artist)),
      async () => {
        const saved = await followSuggestedArtist(item.artist, item.source);
        addCachedWatch(qc, saved);
        return saved;
      },
      "Could not update suggestions"
    );
    if (!watch) return;
    toast({
      tone: "success",
      title: `Following ${item.artist}`,
      description:
        "The first check records existing galleries quietly. New uploads land in Inbox.",
      action: {
        label: "Undo",
        onClick: () => {
          void act(
            () => {
              const restoreWatch = removeCachedWatch(qc, watch.id);
              restore();
              return () => {
                hideSuggestion(qc, item.artist);
                restoreWatch();
              };
            },
            () => removeWatchedSearch(watch.id, watch.revision),
            "Could not undo"
          );
        },
      },
    });
  };
  const dismiss = async (item: SuggestedFollow) => {
    let restore = noop;
    const done = await act(
      () => (restore = hideSuggestion(qc, item.artist)),
      () => dismissSuggestedFollow(item.artist, true),
      "Could not update suggestions"
    );
    if (!done) return;
    toast({
      tone: "info",
      title: "Suggestion hidden",
      description: `${item.artist} won’t be suggested again.`,
      action: {
        label: "Undo",
        onClick: () => {
          void act(
            () => {
              restore();
              return () => {
                hideSuggestion(qc, item.artist);
              };
            },
            () => dismissSuggestedFollow(item.artist, false),
            "Could not undo"
          );
        },
      },
    });
  };

  return (
    <section
      ref={sectionRef}
      aria-labelledby="suggested-follows"
      className="min-w-0 rounded-xl border border-border bg-surface p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2
            id="suggested-follows"
            className="flex items-center gap-2 text-base font-semibold tracking-tight"
          >
            <UserPlus aria-hidden="true" className="h-4 w-4 text-primary" />
            Suggested follows
          </h2>
          <p className="mt-1 text-pretty text-sm text-muted">
            Artists you keep downloading but don’t follow yet.
          </p>
        </div>
      </div>
      <ul className="mt-3 divide-y divide-border md:grid md:grid-cols-2 md:gap-x-6 md:divide-y-0 xl:grid-cols-3">
        {items.map((item, index) => {
          const blocked = accountReason(item.source);
          const searchId = `${reasonId}-search-${index}`;
          return (
            <li
              key={item.artist}
              className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2 py-3 md:border-b md:border-border"
            >
              <div className="min-w-0 flex-[1_1_8rem] max-sm:basis-full">
                <p className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="min-w-0 break-words text-sm font-medium">
                    {item.artist}
                  </span>
                  <SourceBadge source={item.source} />
                </p>
                <p className="mt-0.5 text-xs text-muted">{evidence(item)}</p>
                {item.titles[0] && (
                  <p
                    className="mt-0.5 truncate text-xs text-muted"
                    title={item.titles.join("\n")}
                  >
                    e.g. {item.titles[0]}
                  </p>
                )}
                {blocked && (
                  <p
                    id={`${reasonId}-${index}`}
                    className="mt-0.5 text-pretty text-xs text-warning"
                  >
                    {blocked}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-lg:min-h-11 pointer-coarse:min-h-11"
                  popoverTarget={searchId}
                  aria-label={`Search for ${item.artist}`}
                >
                  Search
                  <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
                </Button>
                <ul
                  id={searchId}
                  popover="auto"
                  aria-label={`Search sources for ${item.artist}`}
                  className="w-40 rounded-lg border border-border bg-surface p-1 text-foreground shadow-xl supports-[position-area:bottom]:inset-auto supports-[position-area:bottom]:m-0 supports-[position-area:bottom]:mt-1 [position-area:block-end_span-inline-end] [position-try-fallbacks:flip-block,flip-inline,flip-block_flip-inline]"
                >
                  {searchScopes.map(({ id, label }) => (
                    <li key={id}>
                      <Link
                        to={`?${new URLSearchParams({
                          tab: "search",
                          source: id,
                          artist: item.artist,
                        })}`}
                        onClick={(event) => {
                          if (
                            !event.ctrlKey &&
                            !event.metaKey &&
                            !event.shiftKey &&
                            !event.altKey
                          )
                            onSearch(event.currentTarget);
                        }}
                        className="flex min-h-9 items-center rounded-md px-3 py-2 text-sm hover:bg-surface-2 max-lg:min-h-11 pointer-coarse:min-h-11"
                      >
                        {label}
                      </Link>
                    </li>
                  ))}
                </ul>
                <Button
                  size="sm"
                  variant="outline"
                  className="max-lg:min-h-11 pointer-coarse:min-h-11"
                  disabled={!!blocked}
                  onClick={() => void follow(item)}
                  aria-label={`Follow ${item.artist}`}
                  aria-describedby={
                    blocked ? `${reasonId}-${index}` : undefined
                  }
                  title={`Watch ${item.query}`}
                >
                  <Plus aria-hidden="true" className="h-3.5 w-3.5" />
                  Follow
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={() => void dismiss(item)}
                  aria-label={`Don’t suggest ${item.artist}`}
                  title="Don’t suggest this artist"
                  className="max-lg:min-h-11 max-lg:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-muted"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
