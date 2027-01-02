/**
 * Image comparison: says whether a gallery on a Doujin Provider and an Owned
 * Copy show the same pictures. A Better Edition Search asks for verdicts and
 * knows nothing of how they are reached. This module decides which images a
 * verdict needs; `comparedImages.ts` fetches and reads them,
 * `imageFingerprint.ts` reduces them to what can be compared,
 * `storedFingerprints.ts` keeps that for the next search, and
 * `pageSampling.ts` says which pages to look at and what they add up to
 * (docs/adr/0002-better-edition-search-compares-images.md).
 */
import { galleryKey } from "../contracts/doujinProviders/index.js";
import type { PageSize } from "../contracts/pageSize.js";
import { awaitWithSignal } from "../lib/abort.js";
import {
  openCopyImages,
  openGalleryImages,
  type ComparedGallery,
  type CopyImages,
  type ComparedPages,
  type GalleryImages,
  type ImageRequests,
  type SampledPages,
} from "./comparedImages.js";
import {
  openFingerprinter,
  openPageMeasurer,
  sameCover,
  samePage,
  type Fingerprint,
} from "./imageFingerprint.js";
import {
  judgePages,
  positionsToSearch,
  sampledPositions,
  type SampledPage,
} from "./pageSampling.js";
import { openFingerprintStore } from "./storedFingerprints.js";

/**
 * What comparing one kind of image said. `unclear` images were read and don't
 * tell, such as nearly blank ones; `unread` ones could not be fetched or read;
 * `not-offered` ones the Doujin Provider does not list, so none was asked for.
 */
export type ImageAnswer =
  "same" | "different" | "unclear" | "unread" | "not-offered";

/** What comparing a gallery's images with an Owned Copy's said. */
export interface ImageVerdict {
  cover: ImageAnswer;
  /** Left out when the covers settled it, which spares looking inside. */
  pages?: ImageAnswer;
}

/**
 * Whether an image that could not be fetched or read kept a comparison from
 * settling. One that failed beside others that settled it did no harm.
 */
export function isNotCompared({ cover, pages }: ImageVerdict): boolean {
  if (cover === "same") return pages === "unread";
  return (
    pages !== "same" &&
    pages !== "different" &&
    (cover === "unread" || pages === "unread")
  );
}

/** An Owned Copy to compare a gallery with. */
export interface ComparedCopy {
  archivePath: string;
  /**
   * Whether the titles already say they are one work. A matching cover then
   * settles it, and the pages are looked at where the covers don't match.
   * Otherwise the pages only confirm a matching cover.
   */
  titlesMatch: boolean;
  /**
   * Set for a copy that may hold the whole gallery and much more: the
   * gallery's pages are then looked for in the copy, not the other way round.
   */
  muchLonger?: boolean;
}

/**
 * The images of one search: each archive's are read at most once, each
 * gallery's fetched at most once per query, and none an earlier search knew.
 */
export interface ImageComparison {
  /**
   * Compare a gallery with Owned Copies: their covers, and inside pages where
   * those are needed (`ComparedCopy`). The verdicts are by archive path. An
   * image that cannot be fetched or read never rejects this. When the search
   * is cancelled there are no verdicts. How the requests to the Doujin
   * Provider ended is added to `requests`, which stands for one query: a
   * gallery compared again with the same one is not fetched again.
   */
  compare(
    gallery: ComparedGallery,
    copies: readonly ComparedCopy[],
    requests: ImageRequests
  ): Promise<ReadonlyMap<string, ImageVerdict>>;
  /**
   * The typical page size of a gallery compared for the same `requests`, when
   * that or an earlier search had its pages listed and the Doujin Provider
   * states their sizes. Sends no request of its own.
   */
  listedPageSize(
    gallery: ComparedGallery,
    requests: ImageRequests
  ): PageSize | undefined;
  /**
   * The typical page size of an Owned Copy, given by archive path; null when
   * none of its sampled pages could be read, or the search is cancelled. Asked
   * for after `compare()`, it reads no page that was compared again.
   */
  copyPageSize(archivePath: string): Promise<PageSize | null>;
}

async function compareCovers(
  gallery: GalleryImages,
  copy: CopyImages
): Promise<ImageAnswer> {
  const theirs = await gallery.cover();
  // Without the gallery's cover there is nothing to open an archive for.
  if (theirs === "not-offered") return theirs;
  const ours = theirs && (await copy.cover());
  if (!theirs || !ours) return "unread";
  const same = sameCover(theirs, ours);
  if (same === null) return "unclear";
  return same ? "same" : "different";
}

/** Look for one sampled page in the gallery or archive that may have it, until it is found. */
async function findPage(
  wanted: Fingerprint | null,
  positions: readonly number[],
  pages: ComparedPages
): Promise<SampledPage> {
  if (!wanted) return "unread";
  if (wanted.nearlyBlank) return "blank";
  let unread = false;
  for (const position of positions) {
    const page = await pages.page(position);
    if (!page) unread = true;
    else if (samePage(wanted, page)) return "found";
  }
  // The page that could not be read may have been the one.
  return unread ? "unread" : "missing";
}

/** What the sampled pages of one side say when looked for in the other. */
const lookFor = async (sample: SampledPages, pages: ComparedPages) =>
  judgePages(
    await Promise.all(
      sample.sampled.map(({ position, fingerprint }) =>
        findPage(
          fingerprint,
          positionsToSearch(position, sample.count, pages.count),
          pages
        )
      )
    )
  );

async function comparePages(
  gallery: GalleryImages,
  copy: CopyImages,
  muchLonger = false
): Promise<ImageAnswer> {
  const theirs = await gallery.pages();
  if (theirs === "not-offered") return theirs;
  if (!theirs) return "unread";
  if (!muchLonger) {
    const ours = await copy.sampledPages();
    return ours ? lookFor(ours, theirs) : "unread";
  }
  const sampled = await Promise.all(
    sampledPositions(theirs.count).map(async (position) => ({
      position,
      fingerprint: await theirs.page(position),
    }))
  );
  const answer = await copy.withPages((ours) =>
    lookFor({ count: theirs.count, sampled }, ours)
  );
  return answer ?? "unread";
}

async function compareImages(
  gallery: GalleryImages,
  copy: CopyImages,
  { titlesMatch, muchLonger }: ComparedCopy
): Promise<ImageVerdict> {
  const cover = await compareCovers(gallery, copy);
  if ((cover === "same") === titlesMatch) return { cover };
  return { cover, pages: await comparePages(gallery, copy, muchLonger) };
}

/**
 * Open the image comparison of one search. Rejects when the image decoder
 * cannot be loaded: the search then runs on metadata alone. `stampOf` gives an
 * archive's change stamp from the library scan, which says whether what an
 * earlier search read of it still holds. Aborting `signal` cancels the requests
 * underway and starts no other work.
 */
export async function openImageComparison(
  stampOf: (archivePath: string) => string | undefined,
  signal?: AbortSignal
): Promise<ImageComparison> {
  const fingerprint = await openFingerprinter(signal);
  const store = openFingerprintStore();
  const galleryImages = openGalleryImages(fingerprint, store, signal);
  const copyImages = openCopyImages(
    fingerprint,
    await openPageMeasurer(),
    store,
    stampOf,
    signal
  );
  // A gallery found by its images is asked about again for uncensored copies.
  const fetchedFor = new WeakMap<ImageRequests, Map<string, GalleryImages>>();
  const imagesOf = (gallery: ComparedGallery, requests: ImageRequests) => {
    const known = fetchedFor.get(requests) ?? new Map<string, GalleryImages>();
    fetchedFor.set(requests, known);
    const key = galleryKey(gallery.source, gallery.galleryId);
    const images = known.get(key) ?? galleryImages(gallery, requests);
    known.set(key, images);
    return images;
  };
  const compare: ImageComparison["compare"] = async (
    gallery,
    copies,
    requests
  ) => {
    const images = imagesOf(gallery, requests);
    return new Map(
      await Promise.all(
        copies.map(
          async (copy) =>
            [
              copy.archivePath,
              await compareImages(images, copyImages(copy.archivePath), copy),
            ] as const
        )
      )
    );
  };
  let underway = 0;
  /** What `work` gives, or else `failed()`, with what was learnt on the way kept for the next search. */
  const saved = async <T>(
    work: () => Promise<T>,
    failed: () => T
  ): Promise<T> => {
    underway++;
    try {
      // Cancelling doesn't wait for an archive that is slow to answer.
      return await awaitWithSignal(work(), signal);
    } catch (error) {
      if (
        signal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      )
        return failed();
      throw error;
    } finally {
      // What a query asks for runs together and is written together.
      if (--underway === 0) store.save();
    }
  };
  return {
    compare: (gallery, copies, requests) =>
      saved(
        () => compare(gallery, copies, requests),
        () => new Map()
      ),
    listedPageSize: (gallery, requests) =>
      imagesOf(gallery, requests).listedPageSize(),
    copyPageSize: (archivePath) =>
      saved(
        () => copyImages(archivePath).pageSize(),
        () => null
      ),
  };
}
