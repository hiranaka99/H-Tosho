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
import type { PageSize } from "../contracts/pageSize.js";
import { awaitWithSignal } from "../providers/lookupCache.js";
import {
  openCopyImages,
  openGalleryImages,
  type ComparedGallery,
  type CopyImages,
  type CopyPages,
  type GalleryImages,
  type GalleryPages,
  type ImageRequests,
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
  /** Left out when their covers match, which spares looking inside. */
  pages?: ImageAnswer;
}

export type { ImageRequests } from "./comparedImages.js";

/**
 * Whether an image that could not be fetched or read kept a comparison from
 * settling. One that failed beside others that settled it did no harm.
 */
export const isNotCompared = ({ cover, pages }: ImageVerdict): boolean =>
  cover !== "same" &&
  pages !== "same" &&
  pages !== "different" &&
  (cover === "unread" || pages === "unread");

/** The images of one search: each archive's are read at most once, and none an earlier search knew. */
export interface ImageComparison {
  /**
   * Compare a gallery with Owned Copies, given by archive path: their covers,
   * and inside pages where those don't match. An image that cannot be fetched
   * or read never rejects this. When the search is cancelled there are no
   * verdicts. How the requests to the Doujin Provider ended is added to
   * `requests`.
   */
  compare(
    gallery: ComparedGallery,
    archivePaths: readonly string[],
    requests: ImageRequests
  ): Promise<ReadonlyMap<string, ImageVerdict>>;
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

/** Look for one sampled page of an Owned Copy in a gallery, until it is found. */
async function findPage(
  wanted: Fingerprint | null,
  positions: readonly number[],
  gallery: GalleryPages
): Promise<SampledPage> {
  if (!wanted) return "unread";
  if (wanted.nearlyBlank) return "blank";
  let unread = false;
  for (const position of positions) {
    const page = await gallery.page(position);
    if (!page) unread = true;
    else if (samePage(wanted, page)) return "found";
  }
  // The page that could not be read may have been the one.
  return unread ? "unread" : "missing";
}

async function comparePages(
  gallery: GalleryImages,
  copy: CopyImages
): Promise<ImageAnswer> {
  const theirs = await gallery.pages();
  if (theirs === "not-offered") return theirs;
  const ours: CopyPages | null = theirs && (await copy.sampledPages());
  if (!theirs || !ours) return "unread";
  return judgePages(
    await Promise.all(
      ours.sampled.map(({ position, fingerprint }) =>
        findPage(
          fingerprint,
          positionsToSearch(position, ours.count, theirs.count),
          theirs
        )
      )
    )
  );
}

async function compareImages(
  gallery: GalleryImages,
  copy: CopyImages
): Promise<ImageVerdict> {
  const cover = await compareCovers(gallery, copy);
  if (cover === "same") return { cover };
  return { cover, pages: await comparePages(gallery, copy) };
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
  const compare: ImageComparison["compare"] = async (
    gallery,
    archivePaths,
    requests
  ) => {
    const images = galleryImages(gallery, requests);
    return new Map(
      await Promise.all(
        archivePaths.map(
          async (archivePath) =>
            [
              archivePath,
              await compareImages(images, copyImages(archivePath)),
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
    } catch {
      return failed();
    } finally {
      // What a query asks for runs together and is written together.
      if (--underway === 0) store.save();
    }
  };
  return {
    compare: (gallery, archivePaths, requests) =>
      saved(
        () => compare(gallery, archivePaths, requests),
        () => new Map()
      ),
    copyPageSize: (archivePath) =>
      saved(
        () => copyImages(archivePath).pageSize(),
        () => null
      ),
  };
}
