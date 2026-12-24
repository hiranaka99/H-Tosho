/**
 * Better Editions found by their cover, where the titles differ: which Owned
 * Copies are worth comparing with a gallery, and which verdicts on their
 * images make it an edition of the same work. The rule and its measurements
 * are in docs/adr/0002-better-edition-search-compares-images.md; loading and
 * comparing the images is `imageComparison.ts`'s part.
 */
import { isDoujinSource, type DoujinSource } from "../contracts/doujin.js";
import { doujinProviders } from "../downloader/providers.js";
import {
  artistKey,
  galleryEdition,
  sameArtistAndLanguage,
  type GalleryIdentity,
} from "./galleryDuplicates.js";
import type { ImageVerdict } from "./imageComparison.js";
import { compareLengths } from "./pageSampling.js";

/**
 * The Doujin Providers whose galleries are found by their cover. Test the
 * thresholds on a new one before adding it (the ADR says how): without it, a
 * find there needs a matching title.
 */
const FOUND_BY_COVER: ReadonlySet<DoujinSource> = new Set([
  "hitomi",
  "nhentai",
  "ehentai",
]);

/**
 * Whether images could show that a gallery is an uncensored edition of an
 * Owned Copy, whatever their titles. It is asked before any image is fetched
 * or read, so a pair that no verdict can settle costs nothing: a gallery much
 * longer than the copy needs its pages compared, and one much shorter is
 * never accepted.
 */
export function mayMatchByCover(
  gallery: GalleryIdentity,
  copy: GalleryIdentity
): boolean {
  const length = comparedLengths(gallery, copy);
  return length === "close" || (length === "longer" && offersPages(gallery));
}

/** How the lengths compare (`compareLengths()`) where the rest of the metadata lets images decide; null where it doesn't. */
function comparedLengths(gallery: GalleryIdentity, copy: GalleryIdentity) {
  const { source } = gallery;
  return isDoujinSource(source) &&
    FOUND_BY_COVER.has(source) &&
    galleryEdition(gallery) === "uncensored" &&
    sameArtistAndLanguage(gallery, copy)
    ? compareLengths(copy.pageCount, gallery.pageCount)
    : null;
}

/** Whether the gallery's Doujin Provider lists pages that can be compared. */
const offersPages = ({ source }: GalleryIdentity): boolean =>
  isDoujinSource(source) && doujinProviders[source].getSmallPages !== undefined;

/**
 * Whether the images of a pair `mayMatchByCover()` let through show the same
 * work: the covers match, and so do the pages where the Doujin Provider offers
 * any. Pages that could not be read, or don't tell, are no match.
 */
export function matchesByCover(verdict: ImageVerdict | undefined): boolean {
  return (
    verdict?.cover === "same" &&
    (verdict.pages === "same" || verdict.pages === "not-offered")
  );
}

/** An uncensored Owned Copy that may hold a gallery's work. */
export interface UncensoredCopy {
  archivePath: string;
  /** It is much longer than the gallery, such as an extended release or a collection. */
  muchLonger: boolean;
}

/**
 * The uncensored Owned Copies that images may show to be a gallery's work, so
 * that it improves on nothing. `copies` is the whole library: a work is owned
 * uncensored whichever library holds it. Unlike a find, the gallery may also be
 * much shorter than the copy, where its pages can show that the copy has them.
 */
export function uncensoredCopies(
  copies: readonly GalleryIdentity[]
): (gallery: GalleryIdentity) => UncensoredCopy[] {
  const byArtist = new Map<string, GalleryIdentity[]>();
  for (const copy of copies) {
    if (!copy.path || galleryEdition(copy) !== "uncensored") continue;
    for (const artist of new Set(copy.artists.map(artistKey))) {
      const known = byArtist.get(artist);
      if (known) known.push(copy);
      else byArtist.set(artist, [copy]);
    }
  }
  return (gallery) => {
    const sameArtist = new Set(
      gallery.artists.flatMap((name) => byArtist.get(artistKey(name)) ?? [])
    );
    return [...sameArtist].flatMap((copy) => {
      const length = comparedLengths(gallery, copy);
      return copy.path &&
        (length === "close" || (length !== null && offersPages(gallery)))
        ? [{ archivePath: copy.path, muchLonger: length === "shorter" }]
        : [];
    });
  };
}
