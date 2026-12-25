import type {
  CbzBrowseReply,
  CbzComicInfoReply,
  CbzImagesReply,
  CbzRootsReply,
  CbzSeriesFilesReply,
  DeletableArchivesReply,
  SeriesDeletionReply,
} from "../../../../server/src/contracts/replies";
import { type GetRequestOptions, requestGet } from "./core";

/** Browse roots for the file picker (download dir + Kavita library paths). */
export const cbzRoots = (options?: GetRequestOptions) =>
  requestGet<CbzRootsReply>("/cbz/roots", options);

/** List a directory's subdirectories and .cbz files. */
export const cbzBrowse = (dir: string, options?: GetRequestOptions) =>
  requestGet<CbzBrowseReply>(
    `/cbz/browse?path=${encodeURIComponent(dir)}`,
    options
  );

/** Read + parse the ComicInfo.xml embedded in a .cbz. */
export const cbzComicInfo = (file: string, options?: GetRequestOptions) =>
  requestGet<CbzComicInfoReply>(
    `/cbz/comicinfo?path=${encodeURIComponent(file)}`,
    options
  );

/** A Kavita series' own .cbz archives on disk (resolved host-side), and the others in its folder. */
export const cbzSeriesFiles = (
  seriesId: number,
  options: GetRequestOptions & {
    chapters?: boolean;
    includeFirstImages?: boolean;
  } = {}
) => {
  const params = new URLSearchParams();
  if (options.chapters === false) params.set("chapters", "false");
  if (options.includeFirstImages) params.set("includeFirstImages", "true");
  const query = params.size ? `?${params}` : "";
  return requestGet<CbzSeriesFilesReply>(
    `/cbz/series/${seriesId}${query}`,
    options
  );
};

/** How many files "Delete files" deletes of a series, and how many stay. */
export const seriesDeletion = (seriesId: number) =>
  requestGet<SeriesDeletionReply>(`/cbz/series/${seriesId}/deletion`);

/** The archives of a series "Delete one file" picks from. */
export const deletableArchives = (seriesId: number) =>
  requestGet<DeletableArchivesReply>(
    `/cbz/series/${seriesId}/deletable-archives`
  );

/** Image entries (pages) of a .cbz, in reading order. */
export const cbzImages = (file: string, options?: GetRequestOptions) =>
  requestGet<CbzImagesReply>(
    `/cbz/images?path=${encodeURIComponent(file)}`,
    options
  );

/** Same-origin URL serving one page image from a .cbz. */
export const cbzPageUrl = (file: string, name: string) =>
  `/api/cbz/page?path=${encodeURIComponent(file)}&name=${encodeURIComponent(name)}`;
