import {
  type ArtistProviderId,
  isArtistSearchPage,
  isArtistWorksPage,
} from "../../../../server/src/contracts/artists";
import { type RequestSignalOption, requestGet } from "./core";

export type {
  ArtistProviderId,
  ProviderArtist,
  ArtistSearchPage,
  ArtistWorksPage,
} from "../../../../server/src/contracts/artists";

export const providerArtists = (
  provider: ArtistProviderId,
  query: string,
  page: number,
  options?: RequestSignalOption
) =>
  requestGet(
    isArtistSearchPage,
    `/providers/${provider}/artists?${new URLSearchParams({ query, page: String(page) })}`,
    options
  );

export const artistWorks = (
  provider: ArtistProviderId,
  artistId: string,
  page: number,
  options?: RequestSignalOption
) =>
  requestGet(
    isArtistWorksPage,
    `/providers/${provider}/artists/${encodeURIComponent(artistId)}/works?page=${page}`,
    options
  );
