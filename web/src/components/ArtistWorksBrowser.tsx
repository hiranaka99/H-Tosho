import * as React from "react";
import {
  keepPreviousData,
  skipToken,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Search,
  Users,
} from "lucide-react";
import { parseProviderArtistUrl } from "../../../server/src/contracts/artists";
import { titleScore } from "../../../server/src/match/normalize";
import {
  artistWorks,
  providerArtists,
  type ArtistProviderId,
  type ProviderArtist,
} from "../lib/api/artists";
import type { MatchCandidate } from "../lib/api/series";
import { PROVIDER_NAMES, cn } from "../lib/utils";
import { Button, Input, Label, SegmentedTabs, Skeleton, Spinner } from "./ui";
import { Cover } from "../pages/downloader/GalleryCard";

const ARTIST_STALE_TIME_MS = 5 * 60_000;

function PageControls({
  page,
  hasNextPage,
  busy,
  onChange,
  onPrefetchNext,
}: {
  page: number;
  hasNextPage: boolean;
  busy: boolean;
  onChange: (page: number) => void;
  onPrefetchNext?: () => void;
}) {
  if (page === 1 && !hasNextPage) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
      <Button
        size="sm"
        variant="outline"
        disabled={page === 1 || busy}
        onClick={() => onChange(page - 1)}
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        Previous
      </Button>
      <span className="text-xs tabular-nums text-muted">Page {page}</span>
      <Button
        size="sm"
        variant="outline"
        disabled={!hasNextPage || busy}
        onPointerEnter={() => {
          if (hasNextPage) onPrefetchNext?.();
        }}
        onFocus={() => {
          if (hasNextPage) onPrefetchNext?.();
        }}
        onClick={() => onChange(page + 1)}
      >
        Next
        <ArrowRight className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

const worksGrid =
  "grid grid-cols-2 items-start gap-x-3 gap-y-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6";

function LoadingWorks({ covers = false }: { covers?: boolean }) {
  if (covers)
    return (
      <div
        role="status"
        aria-label="Loading artist results"
        className={worksGrid}
      >
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="min-w-0 space-y-2">
            <Skeleton className="aspect-[2/3] w-full rounded-lg" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        ))}
      </div>
    );
  return (
    <div
      role="status"
      aria-label="Loading artist results"
      className="space-y-3"
    >
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex gap-3">
          <Skeleton className="h-16 w-11 shrink-0 rounded" />
          <div className="flex-1 space-y-2 py-2">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}

const ProviderResults = React.memo(function ProviderResults({
  provider,
  query,
  active,
  seriesTitle,
  onSelect,
}: {
  provider: ArtistProviderId;
  query: string;
  active: boolean;
  seriesTitle: string;
  onSelect: (candidate: MatchCandidate) => void;
}) {
  const qc = useQueryClient();
  const [artistPage, setArtistPage] = React.useState(1);
  const [artist, setArtist] = React.useState<ProviderArtist | null>(null);
  const [dismissedDirect, setDismissedDirect] = React.useState(false);
  const [worksPage, setWorksPage] = React.useState(1);
  const directRef = React.useMemo(() => {
    const parsed = parseProviderArtistUrl(query);
    return parsed?.providerId === provider ? parsed : null;
  }, [query, provider]);
  const directActive = Boolean(directRef && !dismissedDirect);
  const effectiveArtistId =
    artist?.artistId ?? (directActive ? directRef?.artistId : undefined);
  const search = useQuery({
    queryKey: ["provider-artists", provider, query, artistPage],
    queryFn: ({ signal }) =>
      providerArtists(provider, query, artistPage, { signal }),
    enabled: active && !!query,
    placeholderData: keepPreviousData,
    staleTime: ARTIST_STALE_TIME_MS,
  });
  const works = useQuery({
    queryKey: ["artist-works", provider, effectiveArtistId, worksPage],
    queryFn:
      effectiveArtistId != null
        ? ({ signal }) =>
            artistWorks(provider, effectiveArtistId, worksPage, { signal })
        : skipToken,
    enabled: active && !!effectiveArtistId,
    placeholderData: keepPreviousData,
    staleTime: ARTIST_STALE_TIME_MS,
  });
  const autoSelected = React.useRef(false);
  React.useEffect(() => {
    if (
      !autoSelected.current &&
      !dismissedDirect &&
      search.data?.items.length === 1 &&
      artistPage === 1
    ) {
      autoSelected.current = true;
      setArtist(search.data.items[0]);
    }
  }, [search.data, artistPage, dismissedDirect]);
  const chooseArtist = (item: ProviderArtist) => {
    setDismissedDirect(false);
    setArtist(item);
    setWorksPage(1);
  };
  const clearArtist = () => {
    setArtist(null);
    setDismissedDirect(true);
  };
  const prefetchArtistWorks = (artistId: string, page = 1) => {
    void qc.prefetchQuery({
      queryKey: ["artist-works", provider, artistId, page],
      queryFn: ({ signal }) =>
        artistWorks(provider, artistId, page, { signal }),
      staleTime: ARTIST_STALE_TIME_MS,
    });
  };
  const prefetchArtistSearchPage = (nextPage: number) => {
    if (!query) return;
    void qc.prefetchQuery({
      queryKey: ["provider-artists", provider, query, nextPage],
      queryFn: ({ signal }) =>
        providerArtists(provider, query, nextPage, { signal }),
      staleTime: ARTIST_STALE_TIME_MS,
    });
  };
  const resolvedArtist =
    artist ??
    (directActive
      ? (search.data?.items.find(
          (item) => item.artistId === directRef?.artistId
        ) ??
        search.data?.items[0] ??
        null)
      : null);
  const showingWorks = Boolean(effectiveArtistId);
  const problem = works.isError
    ? { query: works, isWorks: true }
    : !artist && search.isError
      ? { query: search, isWorks: false }
      : null;

  if (!query)
    return (
      <p className="py-5 text-sm text-muted">
        Enter an artist name, or paste an AniList staff, MangaDex author, or
        MyAnimeList people URL.
      </p>
    );
  if (problem)
    return (
      <div role="alert" className="space-y-3 py-3">
        <p className="text-sm font-medium">
          Could not load{" "}
          {problem.isWorks
            ? "this artist’s works"
            : `${PROVIDER_NAMES[provider]} artists`}
        </p>
        <p className="break-words text-sm text-muted">
          {problem.query.error.message}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              void problem.query.refetch();
              if (problem.isWorks && search.isError) void search.refetch();
              else if (!problem.isWorks && works.isError) void works.refetch();
            }}
            disabled={problem.query.isFetching}
          >
            {problem.query.isFetching && <Spinner />}Retry
          </Button>
          {showingWorks && (
            <Button size="sm" variant="ghost" onClick={clearArtist}>
              Choose another artist
            </Button>
          )}
        </div>
      </div>
    );
  if (showingWorks) {
    const artistUrl = resolvedArtist?.url;
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0">
            <h3 className="break-words text-sm font-semibold">
              {resolvedArtist
                ? `Works by ${resolvedArtist.name}`
                : "Works by artist"}
            </h3>
            {artistUrl && (
              <a
                href={artistUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-9 items-center gap-1.5 text-xs text-primary underline-offset-4 hover:underline"
              >
                View artist on {PROVIDER_NAMES[provider]}
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
          <Button size="sm" variant="ghost" onClick={clearArtist}>
            Change artist
          </Button>
        </div>
        {works.isPending ? (
          <LoadingWorks covers />
        ) : !works.data?.items.length ? (
          <p className="py-5 text-sm text-muted">
            No manga or light novels were returned for this artist. You can also
            check their provider page.
          </p>
        ) : (
          <ul
            aria-label="Artist works"
            className={cn(
              `${worksGrid} p-1 transition-opacity`,
              works.isPlaceholderData && "opacity-70"
            )}
          >
            {works.data.items.map((item, index) => (
              <li key={item.providerSeriesId} className="min-w-0">
                <button
                  type="button"
                  aria-label={`Review metadata for ${item.title}`}
                  title={item.title}
                  data-candidate-key={`${provider}:${item.providerSeriesId}`}
                  onClick={() =>
                    onSelect({
                      ...item,
                      score: Math.max(
                        ...[item.title, ...(item.altTitles ?? [])].map(
                          (title) => titleScore(seriesTitle, title)
                        )
                      ),
                    })
                  }
                  className="group flex w-full min-w-0 flex-col gap-2 rounded-lg text-left"
                >
                  <Cover
                    url={item.coverUrl}
                    title={item.title}
                    priority={index < 6}
                    className="aspect-[2/3] w-full rounded-lg bg-surface-2 object-contain"
                  />
                  <span className="block w-full min-w-0">
                    <span className="line-clamp-2 min-h-10 break-words text-sm font-medium leading-5 group-hover:text-primary group-focus-visible:text-primary">
                      {item.title}
                    </span>
                    <span className="mt-1 block text-xs text-muted">
                      {[
                        item.type === "NOVEL" ? "Light novel" : "Manga",
                        item.year,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <PageControls
          page={worksPage}
          hasNextPage={works.data?.hasNextPage ?? false}
          busy={works.isFetching}
          onChange={setWorksPage}
          onPrefetchNext={
            effectiveArtistId
              ? () => prefetchArtistWorks(effectiveArtistId, worksPage + 1)
              : undefined
          }
        />
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        Choose the artist whose works you want to browse on{" "}
        {PROVIDER_NAMES[provider]}.
      </p>
      {search.isPending ? (
        <LoadingWorks />
      ) : !search.data?.items.length ? (
        <p className="py-5 text-sm text-muted">
          No artists found. Try a different spelling, reverse the name order, or
          paste the artist’s provider URL.
        </p>
      ) : (
        <ul
          className={cn(
            "divide-y divide-border transition-opacity",
            search.isPlaceholderData && "opacity-70"
          )}
        >
          {search.data.items.map((item) => (
            <li key={item.artistId}>
              <button
                type="button"
                onPointerEnter={() => prefetchArtistWorks(item.artistId, 1)}
                onFocus={() => prefetchArtistWorks(item.artistId, 1)}
                onClick={() => chooseArtist(item)}
                className="flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-3 text-left hover:bg-surface-2"
              >
                <Users
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 text-muted"
                />
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm font-medium">
                    {item.name}
                  </span>
                  {item.aliases.length > 0 && (
                    <span className="mt-1 block break-words text-xs text-muted">
                      {item.aliases.join(" · ")}
                    </span>
                  )}
                </span>
                <ArrowRight className="h-4 w-4 shrink-0 text-muted" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <PageControls
        page={artistPage}
        hasNextPage={search.data?.hasNextPage ?? false}
        busy={search.isFetching}
        onChange={setArtistPage}
        onPrefetchNext={() => prefetchArtistSearchPage(artistPage + 1)}
      />
    </div>
  );
});

export function ArtistWorksBrowser({
  artists,
  seriesTitle,
  active,
  onSelect,
}: {
  artists: string[];
  seriesTitle: string;
  active: boolean;
  onSelect: (candidate: MatchCandidate) => void;
}) {
  const [draft, setDraft] = React.useState(artists[0] ?? "");
  const [query, setQuery] = React.useState(artists[0] ?? "");
  const [provider, setProvider] = React.useState<ArtistProviderId>("anilist");
  const [visited, setVisited] = React.useState<ReadonlySet<ArtistProviderId>>(
    () => new Set<ArtistProviderId>(["anilist"])
  );
  const selectProvider = React.useCallback((next: ArtistProviderId) => {
    setProvider(next);
    setVisited((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
  }, []);
  const panelId = React.useId(),
    inputId = React.useId();
  // An empty browser starts from the series' first artist once one is known.
  if (!draft && !query && artists[0]) {
    setDraft(artists[0]);
    setQuery(artists[0]);
  }
  return (
    <section aria-label="Browse artist works" className="space-y-4">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const value = draft.trim();
          if (!value) return;
          const reference = parseProviderArtistUrl(value);
          if (reference) selectProvider(reference.providerId);
          setQuery(value);
        }}
        className="space-y-2"
      >
        <Label htmlFor={inputId}>Artist name or provider artist URL</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            id={inputId}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Artist name or provider artist URL"
            autoComplete="off"
            maxLength={500}
          />
          <Button
            type="submit"
            variant="outline"
            className="shrink-0"
            disabled={!draft.trim()}
          >
            <Search className="h-4 w-4" />
            Find artist
          </Button>
        </div>
        {artists.length > 1 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted">Saved artists</span>
            {artists.map((name) => (
              <Button
                key={name}
                size="sm"
                variant="ghost"
                onClick={() => {
                  setDraft(name);
                  setQuery(name);
                }}
              >
                {name}
              </Button>
            ))}
          </div>
        )}
      </form>
      <SegmentedTabs
        items={[
          { id: "anilist", label: "AniList" },
          { id: "mangadex", label: "MangaDex" },
          { id: "myanimelist", label: "MyAnimeList" },
        ]}
        value={provider}
        onChange={selectProvider}
        label="Artist providers"
        panelId={panelId}
      />
      {provider === "myanimelist" && (
        <p className="text-xs text-muted">
          Browse MyAnimeList artist pages. Metadata review requires a
          MyAnimeList Client ID in Settings.
        </p>
      )}
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-${provider}`}
      >
        {(["anilist", "mangadex", "myanimelist"] as const).map((id) => (
          <div key={id} hidden={id !== provider}>
            {visited.has(id) && (
              <ProviderResults
                key={`${id}:${query}`}
                provider={id}
                query={query}
                active={active && provider === id}
                seriesTitle={seriesTitle}
                onSelect={onSelect}
              />
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
