import type {
  ArtistProviderId,
  ArtistSearchPage,
  ArtistWorksPage,
} from "../../../../server/src/contracts/artists";
import { type GetRequestOptions, requestGet } from "./core";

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
  options?: GetRequestOptions
) =>
  requestGet<ArtistSearchPage>(
    `/providers/${provider}/artists?${new URLSearchParams({ query, page: String(page) })}`,
    options
  );

export const artistWorks = (
  provider: ArtistProviderId,
  artistId: string,
  page: number,
  options?: GetRequestOptions
) =>
  requestGet<ArtistWorksPage>(
    `/providers/${provider}/artists/${encodeURIComponent(artistId)}/works?page=${page}`,
    options
  );
