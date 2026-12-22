/**
 * Unified metadata model shared across all H-Tosho providers.
 * This is the canonical shape that the aggregation engine and Kavita sync
 * layer operate on, decoupled from any provider's raw API schema.
 */

import type { MEDIA_TYPES } from "../contracts/providerResults.js";
import type {
  LanguageTitles,
  TitleLanguage,
} from "../contracts/titleLanguage.js";

export type MediaType = (typeof MEDIA_TYPES)[number];

export interface SearchResult {
  providerId: string;
  providerSeriesId: string;
  title: string;
  /** Alternate/romanized titles for matching — the display title may miss the one a folder name uses. */
  altTitles?: string[];
  type: MediaType;
  year?: number;
  coverUrl?: string;
  summary?: string;
  /**
   * The same work's entries on other Metadata Providers, as this provider
   * links them: provider id to that provider's series id.
   */
  sameWork?: Record<string, string>;
  /** A single chapter, such as the pilot a series grew out of. */
  oneShot?: boolean;
  /** A coloured edition of a manga that has its own, original entry. */
  colored?: boolean;
}

/** A single cover image for one volume of a series. */
export interface VolumeCover {
  /** 1-based volume number as published by the provider. */
  number: number;
  /** Resolved CDN URL of the cover image. */
  url: string;
}
/** Unified series-level metadata. All list fields are optional/emptyable. */
export interface SeriesMetadata {
  providerId: string;
  providerSeriesId: string;
  title: string;
  /** Media type as reported by the provider (MANGA, NOVEL, COMIC, WEBTOON). */
  type?: MediaType;
  /** Provider-backed names offered when choosing the ComicInfo.Series value. */
  titleOptions?: string[];
  /** Which language each main title is in; each one is also a title option. */
  titlesByLanguage?: LanguageTitles;
  /**
   * On metadata stored with a match: the title language whose default title was
   * applied, or "picked" when the user chose another title or left it out.
   * Missing on matches applied before the setting existed.
   */
  appliedTitleFrom?: TitleLanguage | "picked";
  year?: number;
  releaseDate?: string;
  summary?: string;
  coverUrl?: string;
  genres: string[];
  tags: string[];
  /** Person roles: Writer / Artist / Illustrator / etc. */
  writers: string[];
  artists: string[];
  readingDirection?: "LTR" | "RTL" | "TBR";
  language?: string;
  /** ONGOING | COMPLETED | HIATUS | CANCELLED | UNKNOWN */
  status?: "ONGOING" | "COMPLETED" | "HIATUS" | "CANCELLED" | "UNKNOWN";
  url?: string;
  /** Per-volume cover art (MangaDex only), one entry per volume number. */
  volumeCovers?: VolumeCover[];
}

/** Unified book/chapter-level metadata (optional per provider). */
export interface BookMetadata {
  providerId: string;
  providerBookId: string;
  title: string;
  number?: string | number;
  releaseDate?: string;
  summary?: string;
  coverUrl?: string;
}

/** Credentials a provider may need (all optional strings). */
export type ProviderCredentials = Record<string, string>;

/** Optional controls for provider metadata reads. */
export interface MetadataFetchOptions {
  /** Skip short-lived provider response caches (used by scheduled match refreshes). */
  bypassCache?: boolean;
}

/** The contract every metadata provider must implement. */
export interface MetadataProvider {
  id: string;
  name: string;
  /** Human friendly accent color used in UI badges. */
  color: string;
  /** Docs/help URL shown in settings. */
  helpUrl?: string;
  supportedTypes: MediaType[];
  /** Whether this provider requires credentials to search. */
  requiresCredentials: boolean;
  /** Field names this provider is known to populate (for UI hints). */
  providesFields: string[];

  /** Inject credentials before search/metadata calls. */
  setCredentials(credentials: ProviderCredentials): void;
  /** Validate the currently-set credentials; throws on failure. */
  testConnection(): Promise<void>;
  search(
    query: string,
    type?: MediaType,
    signal?: AbortSignal
  ): Promise<SearchResult[]>;
  getSeriesMetadata(
    providerSeriesId: string,
    signal?: AbortSignal,
    opts?: MetadataFetchOptions
  ): Promise<SeriesMetadata>;
  /** Optional batch metadata lookup for scheduled refresh. Missing ids fall back to getSeriesMetadata. */
  getSeriesMetadataBatch?(
    providerSeriesIds: string[],
    signal?: AbortSignal,
    opts?: { skipVolumeCovers?: ReadonlySet<string>; bypassCache?: boolean }
  ): Promise<Map<string, SeriesMetadata>>;
  getBookMetadata?(providerBookId: string): Promise<BookMetadata>;
  searchArtists?(
    query: string,
    page?: number
  ): Promise<import("../contracts/artists.js").ArtistSearchPage>;
  getArtist?(
    artistId: string
  ): Promise<import("../contracts/artists.js").ProviderArtist>;
  getArtistWorks?(
    artistId: string,
    page?: number
  ): Promise<import("../contracts/artists.js").ArtistWorksPage>;
}
