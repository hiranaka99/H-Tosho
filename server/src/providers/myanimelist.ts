import { BaseProvider } from "./base.js";
import { ProviderLookupCache } from "./lookupCache.js";
import type {
  MediaType,
  MetadataFetchOptions,
  SeriesMetadata,
  SearchResult,
} from "./types.js";
import {
  anyOf,
  arrayOf,
  isNumber,
  isString,
  isUnknown,
  maybe,
  objectOf,
  readField,
  type Guarded,
} from "../contracts/guards.js";
import { languageTitles } from "../contracts/titleLanguage.js";
import {
  searchMalArtists,
  getMalArtist,
  getMalArtistWorks,
} from "./malArtistPages.js";

// MAL rejects search keywords outside 3–64 characters with HTTP 400 "invalid q".
// Count Unicode code points so truncation never splits a surrogate pair.
const MIN_SEARCH_LENGTH = 3;
const MAX_SEARCH_LENGTH = 64;

/**
 * MyAnimeList - REST API v2. Requires a Client ID (obtain at
 * https://myanimelist.net/devs). Auth uses `X-MAL-CLIENT-ID`.
 */
const isMalImageSet = objectOf({
  large_image_url: maybe(isString),
  image_url: maybe(isString),
});

const isNamed = objectOf({ name: maybe(isString) });

/** A manga node, in the approved-client (`mal_id`, `images`) or public stub (`id`, `main_picture`) shape. */
const isMalNode = objectOf({
  id: maybe(anyOf(isNumber, isString)),
  mal_id: maybe(anyOf(isNumber, isString)),
  title: maybe(isString),
  alternative_titles: maybe(
    objectOf({
      en: maybe(isString),
      ja: maybe(isString),
      synonyms: maybe(arrayOf(isString)),
    })
  ),
  media_type: maybe(isString),
  type: maybe(isString),
  start_date: maybe(isString),
  synopsis: maybe(isString),
  images: maybe(objectOf({ jpg: maybe(isMalImageSet) })),
  main_picture: maybe(
    objectOf({ large: maybe(isString), medium: maybe(isString) })
  ),
  genres: maybe(arrayOf(isNamed)),
  tags: maybe(arrayOf(isNamed)),
  authors: maybe(
    arrayOf(
      objectOf({
        node: maybe(
          objectOf({ first_name: maybe(isString), last_name: maybe(isString) })
        ),
        role: maybe(isString),
      })
    )
  ),
  status: maybe(isString),
});
type MalNode = Guarded<typeof isMalNode>;

const isMalSearchPage = objectOf({
  data: maybe(arrayOf(objectOf({ node: maybe(isMalNode) }))),
});

/** Approved clients wrap the node in `data`; the public stub returns it directly. */
const isMalDetail = anyOf(objectOf({ data: isMalNode }), isMalNode);

const LOOKUP_CACHE_TTL_MS = 3 * 60_000;
const LOOKUP_CACHE_MAX = 200;

class MyAnimeListProvider extends BaseProvider {
  private readonly searchCache = new ProviderLookupCache<SearchResult[]>({
    ttlMs: LOOKUP_CACHE_TTL_MS,
    maxEntries: LOOKUP_CACHE_MAX,
  });
  private readonly metadataCache = new ProviderLookupCache<SeriesMetadata>({
    ttlMs: LOOKUP_CACHE_TTL_MS,
    maxEntries: LOOKUP_CACHE_MAX,
  });

  clearCache(): void {
    this.searchCache.clear();
    this.metadataCache.clear();
  }
  id = "myanimelist";
  name = "MyAnimeList";
  color = "#2e51a2";
  helpUrl = "https://myanimelist.net/devs/api_client_id";
  supportedTypes: MediaType[] = ["MANGA", "NOVEL", "COMIC", "WEBTOON"];
  requiresCredentials = true;
  providesFields = [
    "title",
    "summary",
    "genres",
    "tags",
    "writers",
    "artists",
    "releaseDate",
    "status",
    "cover",
  ];
  protected baseUrl = "https://api.myanimelist.net/v2";
  searchArtists = searchMalArtists;
  getArtist = getMalArtist;
  getArtistWorks = getMalArtistWorks;

  private headers(): Record<string, string> {
    const clientId = this.credentials?.["clientId"] ?? "";
    return { "X-MAL-CLIENT-ID": clientId, Accept: "application/json" };
  }

  async testConnection(): Promise<void> {
    if (!this.credentials?.["clientId"])
      throw new Error("MyAnimeList: missing Client ID");
    // The /manga endpoint requires a `q` search term; use one to validate the key.
    const data = await this.get("/manga?q=test&limit=1", isUnknown, {
      headers: this.headers(),
    });
    if (!Array.isArray(readField(data, "data")))
      throw new Error("MyAnimeList: bad response (check Client ID)");
  }

  /** Cover URL from either the approved-client `images.jpg` shape or the stub `main_picture` shape. */
  private coverUrl(node: MalNode | undefined): string | undefined {
    return (
      node?.images?.jpg?.large_image_url ??
      node?.images?.jpg?.image_url ??
      node?.main_picture?.large ??
      node?.main_picture?.medium ??
      undefined
    );
  }

  async search(
    query: string,
    type?: MediaType,
    signal?: AbortSignal
  ): Promise<SearchResult[]> {
    const characters = Array.from(query.replace(/\s+/gu, " ").trim());
    if (characters.length < MIN_SEARCH_LENGTH) return [];
    const keyword = characters.slice(0, MAX_SEARCH_LENGTH).join("").trimEnd();
    const clientId = this.credentials?.["clientId"] ?? "";
    const key = `${clientId}\0${keyword.toLowerCase()}`;
    const results = await this.searchCache.getOrLoad(
      key,
      async (fetchSignal) => {
        const params = new URLSearchParams({
          q: keyword,
          limit: "20",
          nsfw: "true",
          fields: "alternative_titles,media_type,start_date,synopsis",
        });
        const data = await this.get(
          `/manga?${params.toString()}`,
          isMalSearchPage,
          {
            headers: this.headers(),
            ...(fetchSignal ? { signal: fetchSignal } : {}),
          }
        );
        return (data.data ?? []).map((m) => {
          const a = m.node ?? {};
          return {
            providerId: this.id,
            // Approved clients expose `mal_id`; the public stub exposes `id`.
            providerSeriesId: String(a.mal_id ?? a.id ?? ""),
            title: a.title ?? "Unknown",
            altTitles: [
              ...new Set<string>(
                [
                  a.alternative_titles?.en,
                  a.alternative_titles?.ja,
                  ...(a.alternative_titles?.synonyms ?? []),
                ].filter(
                  (title): title is string =>
                    typeof title === "string" && !!title.trim()
                )
              ),
            ],
            type: malMediaType(a),
            oneShot: (a.media_type ?? a.type) === "one_shot",
            year: malYear(a.start_date),
            coverUrl: this.coverUrl(a),
            summary: a.synopsis ?? undefined,
          };
        });
      },
      { signal }
    );
    return type === "NOVEL"
      ? results.filter((r) => r.type === "NOVEL")
      : results;
  }

  async getSeriesMetadata(
    providerSeriesId: string,
    signal?: AbortSignal,
    opts?: MetadataFetchOptions
  ): Promise<SeriesMetadata> {
    const clientId = this.credentials?.["clientId"] ?? "";
    const key = `${clientId}\0${providerSeriesId}`;
    return this.metadataCache.getOrLoad(
      key,
      async (fetchSignal) => {
        // MAL omits most fields unless `fields=` is requested; ask for exactly
        // what the mapping below consumes so the payload stays small.
        const fields =
          "id,title,main_picture,alternative_titles,start_date,synopsis,genres,authors{first_name,last_name},status,media_type";
        const data = await this.get(
          `/manga/${providerSeriesId}?fields=${encodeURIComponent(fields)}`,
          isMalDetail,
          {
            headers: this.headers(),
            ...(fetchSignal ? { signal: fetchSignal } : {}),
          }
        );
        const node: MalNode =
          "data" in data && isMalNode(data.data) ? data.data : data;
        if (node.id == null && node.mal_id == null) {
          throw new Error(`MyAnimeList: manga ${providerSeriesId} not found`);
        }

        let releaseDate: string | undefined;
        if (node.start_date) {
          const d = new Date(node.start_date);
          if (!Number.isNaN(d.getTime()))
            releaseDate = d.toISOString().slice(0, 10);
        }

        // MAL authors are {node:{id,first_name,last_name},role} with role
        // 'Story' | 'Art' | 'Story & Art' — split them across the unified model
        // (the node itself has no `name`).
        const authors: { name: string; role?: string }[] = (
          node.authors ?? []
        ).map((p) => ({
          name: `${p.node?.first_name ?? ""} ${p.node?.last_name ?? ""}`.trim(),
          role: p.role ?? undefined,
        }));

        return {
          providerId: this.id,
          providerSeriesId,
          title: node.title ?? "Unknown",
          type: malMediaType(node),
          titleOptions: [
            ...new Set<string>(
              [
                node.title,
                node.alternative_titles?.en,
                node.alternative_titles?.ja,
                ...(node.alternative_titles?.synonyms ?? []),
              ].filter(
                (title): title is string =>
                  typeof title === "string" && !!title.trim()
              )
            ),
          ],
          // MAL's main title is the romaji one.
          titlesByLanguage: languageTitles({
            english: node.alternative_titles?.en,
            romaji: node.title,
            native: node.alternative_titles?.ja,
          }),
          year: malYear(node.start_date),
          releaseDate,
          summary: node.synopsis?.trim(),
          coverUrl: this.coverUrl(node),
          genres: (node.genres ?? [])
            .map((g) => g.name)
            .filter((name): name is string => Boolean(name)),
          tags: (node.tags ?? [])
            .map((t) => t.name)
            .filter((name): name is string => Boolean(name)),
          writers: authors
            .filter((p) => p.role === "Story" || p.role === "Story & Art")
            .map((p) => p.name)
            .filter(Boolean),
          artists: authors
            .filter((p) => p.role === "Art" || p.role === "Story & Art")
            .map((p) => p.name)
            .filter(Boolean),
          readingDirection: "RTL",
          language: "en",
          status: mapMalStatus(node.status ?? undefined),
          url: `https://myanimelist.net/manga/${providerSeriesId}`,
        };
      },
      { signal, bypassCache: opts?.bypassCache }
    );
  }
}

function malMediaType(node: MalNode): MediaType {
  const rawType = node.media_type ?? node.type;
  if (rawType === "light_novel" || rawType === "novel") return "NOVEL";
  return rawType === "doujinshi" ? "COMIC" : "MANGA";
}

/**
 * The year of a MAL date (`YYYY`, `YYYY-MM` or `YYYY-MM-DD`). Each parses as
 * midnight UTC, which west of UTC is still the day before, and on 1 January
 * the year before.
 */
function malYear(date: string | null | undefined): number | undefined {
  if (!date) return undefined;
  const year = new Date(date).getUTCFullYear();
  return Number.isNaN(year) ? undefined : year;
}

function mapMalStatus(status: string | undefined): SeriesMetadata["status"] {
  switch (status) {
    case "currently_publishing":
    case "ongoing":
      return "ONGOING";
    case "finished":
      return "COMPLETED";
    case "hiatus":
      return "HIATUS";
    case "discontinued":
      return "CANCELLED";
    case undefined:
    default:
      return "UNKNOWN";
  }
}

export const myAnimeListProvider: MyAnimeListProvider =
  new MyAnimeListProvider();
