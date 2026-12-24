/**
 * Image comparison: says whether a gallery on a Doujin Provider and an Owned
 * Copy show the same pictures. A Better Edition Search asks for verdicts and
 * knows nothing of how they are reached: this module fetches the gallery's
 * images, reads the archive's, fingerprints both and applies the thresholds
 * (docs/adr/0002-better-edition-search-compares-images.md).
 *
 * `sharp`, the decoder, is loaded when a comparison is opened and never at
 * startup, so an installation where it cannot load runs without it.
 */
import type { DoujinSource } from "../contracts/doujin.js";
import { fetchCover } from "../downloader/coverFetch.js";
import { doujinProviders } from "../downloader/providers.js";
import type { DoujinSearchResult } from "../downloader/types.js";
import { readCoverImage } from "../lib/cbz.js";
import { createSlots } from "../lib/slots.js";
import { awaitWithSignal } from "../providers/lookupCache.js";

/**
 * What comparing a gallery's images with an Owned Copy's said: their covers
 * match, nothing matches, or an image of either could not be read.
 */
export type ImageVerdict = "cover" | "different" | "not-compared";

/** The images of one search: each archive's are read at most once. */
export interface ImageComparison {
  /**
   * Compare a gallery with Owned Copies, given by archive path. An image that
   * cannot be fetched or read is tried twice, then its verdict is
   * `not-compared`; so is every verdict still open when the search is
   * cancelled. Never rejects.
   */
  compare(
    gallery: ComparedGallery,
    archivePaths: readonly string[]
  ): Promise<ReadonlyMap<string, ImageVerdict>>;
}

export type ComparedGallery = Pick<DoujinSearchResult, "source" | "coverUrl">;

/** How many bits of the 64-bit hashes may differ between two matching covers. */
const COVER_MAX_DISTANCE = 8;

/** Images fetched at once from one Doujin Provider. */
const FETCHES_AT_ONCE = 4;
/** Archives read at once: library storage may be a slow share. */
const ARCHIVES_AT_ONCE = 2;
/**
 * Images decoded at once, each on one thread. Decoding runs on the four
 * threads file reads share, so it never takes them all.
 */
const DECODES_AT_ONCE = 2;
/** Larger images are not decoded: the header alone could ask for gigabytes. */
const MAX_PIXELS = 100_000_000;
/** The longest side of the version the hashes are computed from. */
const WORKING_SIZE = 512;

/** An image's gradient hashes: 64 bits for its layout, 256 for more detail. */
interface Fingerprint {
  coarse: bigint;
  fine: bigint;
}

type Decoder = (typeof import("sharp"))["default"];

/** Load the decoder; Node keeps the module, so only the first call costs time. */
async function loadDecoder(): Promise<Decoder> {
  const { default: sharp } = await import("sharp");
  sharp.concurrency(1);
  // Every image is decoded once, so libvips has nothing to reuse.
  sharp.cache(false);
  return sharp;
}

interface GreyImage {
  pixels: Uint8Array;
  width: number;
  height: number;
}

/** Decode an image to greyscale, no larger than the hashes need. */
async function decodeGrey(sharp: Decoder, bytes: Buffer): Promise<GreyImage> {
  const { data, info } = await sharp(bytes, {
    limitInputPixels: MAX_PIXELS,
    // A slightly damaged page still shows its picture; a truncated one may not.
    failOn: "error",
  })
    .flatten({ background: "#ffffff" })
    .toColourspace("srgb")
    .resize({
      width: WORKING_SIZE,
      height: WORKING_SIZE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const pixels = new Uint8Array(width * height);
  for (let at = 0, from = 0; at < pixels.length; at++, from += channels)
    // Pillow's integer ITU-R 601 weights; sharp's own greyscale() uses others.
    pixels[at] =
      channels < 3
        ? data[from]
        : (data[from] * 19595 +
            data[from + 1] * 38470 +
            data[from + 2] * 7471 +
            0x8000) >>
          16;
  return { pixels, width, height };
}

const sinc = (x: number) =>
  x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);

/** Which source samples make up each resized one, and by how much (Lanczos, three lobes). */
function lanczosWeights(
  from: number,
  to: number
): { first: number; weights: number[] }[] {
  const scale = from / to;
  const stretch = Math.max(scale, 1);
  return Array.from({ length: to }, (_, index) => {
    const centre = (index + 0.5) * scale;
    const first = Math.max(0, Math.trunc(centre - 3 * stretch + 0.5));
    const end = Math.min(from, Math.trunc(centre + 3 * stretch + 0.5));
    const weights: number[] = [];
    for (let at = first; at < end; at++) {
      const x = (at + 0.5 - centre) / stretch;
      weights.push(Math.abs(x) < 3 ? sinc(x) * sinc(x / 3) : 0);
    }
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    return { first, weights: weights.map((weight) => weight / total) };
  });
}

/**
 * Resize a greyscale image as Pillow's `resize(…, LANCZOS)` does, across and
 * then down. The thresholds were measured on that resize; sharp's own moves
 * up to 14 of a hash's 64 bits.
 */
function resizeGrey(
  { pixels, width, height }: GreyImage,
  toWidth: number,
  toHeight: number
): Uint8ClampedArray {
  const across = lanczosWeights(width, toWidth);
  const down = lanczosWeights(height, toHeight);
  // Both hold whole numbers from 0 to 255: they round and clamp what is stored.
  const narrowed = new Uint8ClampedArray(toWidth * height);
  for (let y = 0; y < height; y++)
    for (const [x, { first, weights }] of across.entries()) {
      let sum = 0;
      for (let k = 0; k < weights.length; k++)
        sum += weights[k] * pixels[y * width + first + k];
      narrowed[y * toWidth + x] = sum;
    }
  const resized = new Uint8ClampedArray(toWidth * toHeight);
  for (const [y, { first, weights }] of down.entries())
    for (let x = 0; x < toWidth; x++) {
      let sum = 0;
      for (let k = 0; k < weights.length; k++)
        sum += weights[k] * narrowed[(first + k) * toWidth + x];
      resized[y * toWidth + x] = sum;
    }
  return resized;
}

/** One bit per pixel of a `size`×`size` grid: whether the pixel to its right is brighter. */
function gradientHash(image: GreyImage, size: number): bigint {
  const small = resizeGrey(image, size + 1, size);
  let hash = 0n;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const at = y * (size + 1) + x;
      hash = (hash << 1n) | (small[at + 1] > small[at] ? 1n : 0n);
    }
  return hash;
}

/** How many bits two hashes differ by. */
function distance(a: bigint, b: bigint): number {
  let bits = 0;
  for (let rest = a ^ b; rest; rest &= rest - 1n) bits++;
  return bits;
}

const coversMatch = (a: Fingerprint, b: Fingerprint) =>
  distance(a.coarse, b.coarse) <= COVER_MAX_DISTANCE;

/** What `read` gives, asked a second time when it gives nothing or fails. */
async function triedTwice<T>(read: () => Promise<T | null>): Promise<T | null> {
  const attempt = () => read().catch(() => null);
  return (await attempt()) ?? attempt();
}

/**
 * Open the image comparison of one search. Rejects when the decoder cannot be
 * loaded: the search then runs on metadata alone. Aborting `signal` cancels
 * the requests underway and starts no other work.
 */
export async function openImageComparison(
  signal?: AbortSignal
): Promise<ImageComparison> {
  const sharp = await loadDecoder();
  const decodeSlot = createSlots(DECODES_AT_ONCE);
  const archiveSlot = createSlots(ARCHIVES_AT_ONCE);
  const fetchSlots = new Map<DoujinSource, ReturnType<typeof createSlots>>();
  const archiveCovers = new Map<string, Promise<Fingerprint | null>>();

  const fingerprint = (bytes: Buffer): Promise<Fingerprint> =>
    decodeSlot(async () => {
      signal?.throwIfAborted();
      const image = await decodeGrey(sharp, bytes);
      return { coarse: gradientHash(image, 8), fine: gradientHash(image, 16) };
    });

  const fetchSlot = (source: DoujinSource) => {
    const known = fetchSlots.get(source);
    if (known) return known;
    const slot = createSlots(FETCHES_AT_ONCE);
    fetchSlots.set(source, slot);
    return slot;
  };

  const galleryCover = ({ source, coverUrl }: ComparedGallery) => {
    if (!coverUrl) return Promise.resolve(null);
    const url = doujinProviders[source].smallCoverUrl?.(coverUrl) ?? coverUrl;
    return fetchSlot(source)(() =>
      triedTwice(async () => {
        signal?.throwIfAborted();
        const cover = await fetchCover(url, signal, { cancelFetch: true });
        return cover.ok ? fingerprint(cover.bytes) : null;
      })
    );
  };

  const archiveCover = (archivePath: string) => {
    let cover = archiveCovers.get(archivePath);
    if (!cover) {
      cover = archiveSlot(() =>
        triedTwice(async () => {
          signal?.throwIfAborted();
          const page = await readCoverImage(archivePath);
          return page && fingerprint(page.data);
        })
      );
      archiveCovers.set(archivePath, cover);
    }
    return cover;
  };

  const compare: ImageComparison["compare"] = async (gallery, archivePaths) => {
    const theirs = await galleryCover(gallery);
    const verdicts = await Promise.all(
      archivePaths.map(async (archivePath): Promise<[string, ImageVerdict]> => {
        // Without the gallery's cover there is nothing to open an archive for.
        const ours = theirs && (await archiveCover(archivePath));
        if (!theirs || !ours) return [archivePath, "not-compared"];
        return [archivePath, coversMatch(theirs, ours) ? "cover" : "different"];
      })
    );
    return new Map(verdicts);
  };
  return {
    // Cancelling doesn't wait for an archive that is slow to answer.
    compare: (gallery, archivePaths) =>
      awaitWithSignal(compare(gallery, archivePaths), signal).catch(
        () =>
          new Map(
            archivePaths.map((archivePath) => [archivePath, "not-compared"])
          )
      ),
  };
}
