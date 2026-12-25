import { BaseProvider } from "./base.js";
import type {
  MediaType,
  MetadataFetchOptions,
  SeriesMetadata,
  SearchResult,
} from "./types.js";
import type {
  ProviderArtist,
  ArtistSearchPage,
  ArtistWorksPage,
} from "../contracts/artists.js";
import { languageTitles } from "../contracts/titleLanguage.js";
import { anilistClient, ANILIST_API_URL } from "./anilistClient.js";
import {
  arrayOf,
  isBoolean,
  isNumber,
  isString,
  maybe,
  mismatchPath,
  nullable,
  objectOf,
  readField,
  type Guard,
  type Guarded,
} from "../contracts/guards.js";

const isAniListTitle = objectOf({
  romaji: maybe(isString),
  english: maybe(isString),
  native: maybe(isString),
  userPreferred: maybe(isString),
});

/**
 * A Media node. Each query selects its own fields and GraphQL sends null for
 * any it lacks, so everything but the id and title may be missing.
 */
const isAniListMedia = objectOf({
  id: isNumber,
  /** The same work on MyAnimeList. */
  idMal: maybe(isNumber),
  title: isAniListTitle,
  /** Alternate titles as entered by the community — may carry stray whitespace or nulls. */
  synonyms: maybe(arrayOf(nullable(isString))),
  format: maybe(isString),
  coverImage: maybe(
    objectOf({ extraLarge: maybe(isString), large: maybe(isString) })
  ),
  description: maybe(isString),
  averageScore: maybe(isNumber),
  startDate: maybe(
    objectOf({
      year: maybe(isNumber),
      month: maybe(isNumber),
      day: maybe(isNumber),
    })
  ),
  genres: maybe(arrayOf(isString)),
  tags: maybe(arrayOf(objectOf({ name: isString }))),
  // NOTE: AniList removed the `authors`/`artists` fields and `Studio.isMain`;
  // `studios` is now a connection exposing `nodes`.
  studios: maybe(
    objectOf({ nodes: maybe(arrayOf(objectOf({ name: maybe(isString) }))) })
  ),
  status: maybe(isString),
});
type AniListMedia = Guarded<typeof isAniListMedia>;

/** The title a candidate is shown under: romaji, then English, then native. */
function displayTitle(title: AniListMedia["title"]): string {
  return title.romaji || title.english || title.native || "Unknown";
}

const isAniListStaff = objectOf({
  id: isNumber,
  name: objectOf({
    full: maybe(isString),
    native: maybe(isString),
    alternative: maybe(arrayOf(nullable(isString))),
  }),
});
type AniListStaff = Guarded<typeof isAniListStaff>;

const isPageInfo = objectOf({ hasNextPage: isBoolean });
const isMediaPage = objectOf({
  Page: maybe(objectOf({ media: maybe(arrayOf(isAniListMedia)) })),
});

/** Short-lived response cache bounds (per provider instance). */
const GQL_CACHE_TTL_MS = 10 * 60_000;
const GQL_CACHE_MAX = 256;

/**
 * AniList (GraphQL) — primary source for manga & light novel metadata:
 * summary, tags, release date.
 */
export class AniListProvider extends BaseProvider {
  private readonly client: typeof anilistClient;

  constructor(client = anilistClient) {
    super();
    this.client = client;
  }
  id = "anilist";
  name = "AniList";
  color = "#02b304";
  helpUrl = "https://docs.anilist.co/guide/http/";
  supportedTypes: MediaType[] = ["MANGA", "NOVEL"];
  requiresCredentials = false;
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
  protected baseUrl = ANILIST_API_URL;

  /**
   * Successful responses for identical queries, kept briefly. AniList allows
   * one request per ~2.1 s through a single FIFO, so repeat lookups (reopening
   * an identify dialog, re-running a match, paging back) would otherwise wait
   * in line behind every queued request for data fetched moments ago. Errors
   * and rate-limited responses are never cached. Entries are read-only.
   */
  private readonly responseCache = new Map<
    string,
    { at: number; data: unknown }
  >();

  /**
   * Run a query and narrow its `data` with `guard`. A cached answer is checked
   * again, since one query string is cached for every caller that sends it.
   */
  private async gql<TData>(
    query: string,
    variables: Record<string, unknown>,
    guard: Guard<TData>,
    signal?: AbortSignal,
    cache = true
  ): Promise<TData | null> {
    const key = JSON.stringify([query, variables]);
    const hit = cache ? this.responseCache.get(key) : undefined;
    if (hit && Date.now() - hit.at < GQL_CACHE_TTL_MS) {
      signal?.throwIfAborted();
      this.responseCache.delete(key);
      this.responseCache.set(key, hit);
      return this.checkedData(guard, hit.data);
    }
    if (hit) this.responseCache.delete(key);
    const response = await this.client.post({ query, variables }, signal);
    if (response.status >= 400)
      throw new Error(this.describeError(response.status, response.data));
    // GraphQL can return validation/execution errors with HTTP 200 — surface them
    // instead of silently treating the response as an empty result.
    const errors = readField(response.data, "errors");
    const firstError: unknown = Array.isArray(errors) ? errors[0] : undefined;
    const err = readField(firstError, "message");
    if (err)
      throw new Error(
        `AniList GraphQL error: ${(typeof err === "string" ? err : (JSON.stringify(err) ?? "")).slice(0, 240)}`
      );
    const data = readField(response.data, "data") ?? null;
    const checked = this.checkedData(guard, data);
    while (this.responseCache.size >= GQL_CACHE_MAX) {
      const oldest = this.responseCache.keys().next();
      if (oldest.done) break;
      this.responseCache.delete(oldest.value);
    }
    this.responseCache.set(key, { at: Date.now(), data });
    return checked;
  }

  private checkedData<TData>(guard: Guard<TData>, data: unknown): TData | null {
    if (data === null || guard(data)) return data;
    throw new Error(
      `AniList sent an unexpected response (${mismatchPath(guard, data)})`
    );
  }

  async testConnection(): Promise<void> {
    // Always a live round-trip: a cached answer would not prove connectivity.
    await this.gql(
      "{ Media(id: 1) { id } }",
      {},
      objectOf({ Media: maybe(objectOf({ id: isNumber })) }),
      undefined,
      false
    );
  }

  async search(
    query: string,
    type?: string,
    signal?: AbortSignal
  ): Promise<SearchResult[]> {
    const isNovel = type === "NOVEL";
    const formatIn = isNovel ? "NOVEL" : "MANGA, ONE_SHOT, NOVEL";
    const result = await this.gql(
      `query ($search: String) {
        Page(perPage: 20, page: 1) {
          media(format_in: [${formatIn}] search: $search sort: SEARCH_MATCH) {
            id
            idMal
            title { romaji english native }
            synonyms
            format
            coverImage { extraLarge }
            averageScore
            startDate { year }
            description
          }
        }
      }`,
      { search: query },
      isMediaPage,
      signal
    );
    const media: AniListMedia[] = result?.Page?.media ?? [];
    return media
      .filter((m) => (isNovel ? m.format === "NOVEL" : true))
      .map((m) => ({
        providerId: this.id,
        providerSeriesId: String(m.id),
        title: displayTitle(m.title),
        altTitles: [
          ...new Set(
            [
              m.title.romaji,
              m.title.english,
              m.title.native,
              ...(m.synonyms ?? []),
            ]
              .filter(
                (value): value is string =>
                  typeof value === "string" && !!value.trim()
              )
              .map((value) => value.trim())
          ),
        ],
        type: (m.format === "NOVEL"
          ? "NOVEL"
          : "MANGA") as SearchResult["type"],
        year: m.startDate?.year ?? undefined,
        coverUrl: m.coverImage?.extraLarge ?? undefined,
        summary: m.description?.replace(/<[^>]*>/g, "").trim(),
        oneShot: m.format === "ONE_SHOT",
        sameWork: m.idMal ? { myanimelist: String(m.idMal) } : undefined,
      }));
  }

  private mapMediaToSeriesMetadata(m: AniListMedia): SeriesMetadata {
    const date = m.startDate;
    const releaseDate =
      date?.year != null
        ? `${date.year}-${String(date.month ?? 1).padStart(2, "0")}-${String(date.day ?? 1).padStart(2, "0")}`
        : undefined;

    // Every known title (main fields + community synonyms) as plain strings —
    // the same convention as MangaDex's titleVariants: the identify dialog
    // offers each one for the ComicInfo.Series value, and apply validates
    // selectedTitle against this list. Synonyms may carry stray whitespace.
    const title = displayTitle(m.title);
    const titleOptions = [
      ...new Set(
        [
          m.title.romaji,
          m.title.english,
          m.title.native,
          m.title.userPreferred,
          ...(m.synonyms ?? []),
        ]
          .filter((v): v is string => typeof v === "string" && v.trim() !== "")
          .map((v) => v.trim())
      ),
    ];
    if (!titleOptions.includes(title)) titleOptions.unshift(title);

    return {
      providerId: this.id,
      providerSeriesId: String(m.id),
      title,
      type: m.format === "NOVEL" ? "NOVEL" : "MANGA",
      titleOptions,
      titlesByLanguage: languageTitles({
        english: m.title.english,
        romaji: m.title.romaji,
        native: m.title.native,
      }),
      year: date?.year ?? undefined,
      releaseDate,
      summary: m.description?.replace(/<[^>]*>/g, "").trim(),
      coverUrl: m.coverImage?.extraLarge || m.coverImage?.large || undefined,
      genres: m.genres ?? [],
      tags: m.tags?.map((t) => t.name) ?? [],
      // AniList no longer exposes author/artist data for media, so these are empty.
      writers: [],
      artists: [],
      readingDirection: "RTL",
      status: mapAniListStatus(m.status ?? ""),
      url: `https://anilist.co/manga/${m.id}`,
    };
  }

  async getSeriesMetadata(
    providerSeriesId: string,
    signal?: AbortSignal,
    opts?: MetadataFetchOptions
  ): Promise<SeriesMetadata> {
    const result = await this.gql(
      `query ($id: Int) {
        Media(id: $id) {
          id
          title { romaji english native userPreferred }
          format
          coverImage { extraLarge large }
          description
          averageScore
          startDate { year month day }
          genres
          tags { name }
          studios { nodes { name } }
          status
          synonyms
        }
      }`,
      { id: Number(providerSeriesId) },
      objectOf({ Media: maybe(isAniListMedia) }),
      signal,
      !opts?.bypassCache
    );
    const m = result?.Media;
    if (!m) throw new Error(`AniList: media ${providerSeriesId} not found`);
    return this.mapMediaToSeriesMetadata(m);
  }

  async getSeriesMetadataBatch(
    providerSeriesIds: string[],
    signal?: AbortSignal,
    opts?: { skipVolumeCovers?: ReadonlySet<string>; bypassCache?: boolean }
  ): Promise<Map<string, SeriesMetadata>> {
    const out = new Map<string, SeriesMetadata>();
    const validIds = [
      ...new Set(
        providerSeriesIds
          .map((id) => Number(id))
          .filter((id) => Number.isSafeInteger(id) && id > 0)
      ),
    ].toSorted((a, b) => a - b);
    for (let i = 0; i < validIds.length; i += 50) {
      signal?.throwIfAborted();
      const ids = validIds.slice(i, i + 50);
      const result = await this.gql(
        `query ($ids: [Int]) {
          Page(page: 1, perPage: 50) {
            media(id_in: $ids) {
              id
              title { romaji english native userPreferred }
              format
              coverImage { extraLarge large }
              description
              averageScore
              startDate { year month day }
              genres
              tags { name }
              studios { nodes { name } }
              status
              synonyms
            }
          }
        }`,
        { ids },
        isMediaPage,
        signal,
        !opts?.bypassCache
      );
      for (const m of result?.Page?.media ?? []) {
        out.set(String(m.id), this.mapMediaToSeriesMetadata(m));
      }
    }
    return out;
  }

  private artist(staff: AniListStaff): ProviderArtist {
    return {
      providerId: "anilist",
      artistId: String(staff.id),
      name: staff.name.full || staff.name.native || `Staff #${staff.id}`,
      aliases: [
        ...new Set(
          [staff.name.native, ...(staff.name.alternative ?? [])].filter(
            (value): value is string => !!value?.trim()
          )
        ),
      ],
      url: `https://anilist.co/staff/${staff.id}`,
    };
  }

  async searchArtists(search: string, page = 1): Promise<ArtistSearchPage> {
    const result = await this.gql(
      `query ($search: String!, $page: Int!) {
        Page(page: $page, perPage: 25) {
          pageInfo { hasNextPage }
          staff(search: $search, sort: SEARCH_MATCH) { id name { full native alternative } }
        }
      }`,
      { search, page },
      objectOf({
        Page: maybe(
          objectOf({ staff: arrayOf(isAniListStaff), pageInfo: isPageInfo })
        ),
      })
    );
    if (!result?.Page) throw new Error("AniList did not return artist results");
    return {
      items: result.Page.staff.map((item) => this.artist(item)),
      page,
      hasNextPage: result.Page.pageInfo.hasNextPage,
    };
  }

  async getArtist(artistId: string): Promise<ProviderArtist> {
    const result = await this.gql(
      `query ($id: Int!) { Staff(id: $id) { id name { full native alternative } } }`,
      { id: Number(artistId) },
      objectOf({ Staff: maybe(isAniListStaff) })
    );
    if (!result?.Staff) throw new Error("AniList artist not found");
    return this.artist(result.Staff);
  }

  async getArtistWorks(artistId: string, page = 1): Promise<ArtistWorksPage> {
    const result = await this.gql(
      `query ($id: Int!, $page: Int!) {
        Staff(id: $id) {
          staffMedia(type: MANGA, page: $page, perPage: 25, sort: [TITLE_ROMAJI, ID]) {
            pageInfo { hasNextPage }
            nodes { id title { romaji english native } synonyms format coverImage { extraLarge } startDate { year } description }
          }
        }
      }`,
      { id: Number(artistId), page },
      objectOf({
        Staff: maybe(
          objectOf({
            staffMedia: objectOf({
              nodes: arrayOf(isAniListMedia),
              pageInfo: isPageInfo,
            }),
          })
        ),
      })
    );
    if (!result?.Staff) throw new Error("AniList artist not found");
    const works = result.Staff.staffMedia;
    // staffMedia includes every production role and has no title-search filter.
    // Keep the whole page; title similarity must not hide manual candidates.
    const items: SearchResult[] = [
      ...new Map(works.nodes.map((media) => [media.id, media])).values(),
    ].map((media) => ({
      providerId: this.id,
      providerSeriesId: String(media.id),
      title: displayTitle(media.title),
      altTitles: [
        ...new Set(
          [
            media.title.romaji,
            media.title.english,
            media.title.native,
            ...(media.synonyms ?? []),
          ].filter((value): value is string => !!value?.trim())
        ),
      ],
      type: media.format === "NOVEL" ? "NOVEL" : "MANGA",
      year: media.startDate?.year ?? undefined,
      coverUrl: media.coverImage?.extraLarge ?? undefined,
      summary: media.description?.replace(/<[^>]*>/g, "").trim(),
    }));
    return { items, page, hasNextPage: works.pageInfo.hasNextPage };
  }
}

function mapAniListStatus(status: string): SeriesMetadata["status"] {
  switch (status) {
    case "RELEASING":
    case "CURRENT":
      return "ONGOING";
    case "FINISHED":
    case "ENDED":
      return "COMPLETED";
    case "HIATUS":
      return "HIATUS";
    case "CANCELED":
    case "DROPPED":
      return "CANCELLED";
    default:
      return "UNKNOWN";
  }
}

export const anilistProvider: AniListProvider = new AniListProvider();
