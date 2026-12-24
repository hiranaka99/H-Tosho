/**
 * Image fingerprints: decodes a picture, reduces it to two gradient hashes and
 * says whether two of them show the same picture. How, and the measurements
 * behind the thresholds, are in
 * docs/adr/0002-better-edition-search-compares-images.md.
 *
 * `sharp`, the decoder, is loaded by `openFingerprinter()` and never at
 * startup, so an installation where it cannot load runs without it.
 */
import {
  detectImageFormat,
  type ImageFormat,
} from "../downloader/ehentaiClient.js";
import type { PageSize } from "../contracts/pageSize.js";
import { createSlots } from "../lib/slots.js";

/** What an image's pixels say about it, whatever its size, format or quality. */
export interface Fingerprint {
  /** Gradient hashes: 64 bits for the layout, 256 for more detail. */
  coarse: bigint;
  fine: bigint;
  /**
   * There is next to nothing on the picture, so its hashes are noise: two such
   * pictures can agree on every bit and still be of different works.
   */
  nearlyBlank: boolean;
  /** The size of the file it was read from. For a small rendition, not that of the page it shows. */
  size: PageSize;
}

/**
 * The version of how an image becomes a `Fingerprint`. Raise it by one with
 * every change to the values `fingerprintOf()` gives for the same file:
 * fingerprints kept from another version are then not used. A new field needs
 * no rise once `storedFingerprints.ts` asks for it: a fingerprint kept without
 * it is not used either. The thresholds below are applied afterwards and don't
 * count.
 */
export const FINGERPRINT_VERSION = 1;

/** How many bits of the 64-bit hashes may differ between two matching covers. */
const COVER_MAX_DISTANCE = 8;
/** How many bits of either hash may differ between two matching inside pages. */
const PAGE_MAX_DISTANCE = { coarse: 10, fine: 70 };
/** A picture is nearly blank when the brightness of its 9×8 version deviates by no more than this. */
const BLANK_MAX_DEVIATION = 25;

/**
 * Larger images are not decoded: the header alone could ask for gigabytes.
 * AVIF takes about 18 bytes per pixel to decode, the other formats at most 5,
 * so one decode stays under about 450 MB (measured, see the ADR).
 */
const MAX_PIXELS = 60_000_000;
const MAX_AVIF_PIXELS = 25_000_000;
/** The longest side of the version the hashes are computed from. */
const WORKING_SIZE = 512;

type Decoder = (typeof import("sharp"))["default"];
type Sharp = ReturnType<Decoder>;

/** Load the decoder; Node keeps the module, so only the first call costs time. */
async function loadDecoder(): Promise<Decoder> {
  const { default: sharp } = await import("sharp");
  sharp.concurrency(1);
  // Every image is decoded once, so libvips has nothing to reuse.
  sharp.cache(false);
  return sharp;
}

/**
 * The format of a picture H-Tosho compares, by its bytes and never by its name
 * or declared type; null for anything else. sharp would also render SVG, which
 * is a document an archive or a Doujin Provider has no reason to send.
 */
function rasterFormat(bytes: Buffer): ImageFormat | "avif" | null {
  const format = detectImageFormat(bytes);
  if (format || bytes.toString("latin1", 4, 8) !== "ftyp") return format;
  // The brands of an ISO media file: the main one, a version, the compatible ones.
  const end = Math.min(bytes.readUInt32BE(0), bytes.length, 256);
  for (let at = 8; at + 4 <= end; at += 4)
    if (at !== 12 && bytes.toString("latin1", at, at + 4) === "avif")
      return "avif";
  return null;
}

/** Open an image to decode it or read its header; rejects when it is no picture H-Tosho compares. */
function openImage(sharp: Decoder, bytes: Buffer): Sharp {
  const format = rasterFormat(bytes);
  if (!format) throw new Error("Not a picture H-Tosho compares");
  return sharp(bytes, {
    limitInputPixels: format === "avif" ? MAX_AVIF_PIXELS : MAX_PIXELS,
    // A slightly damaged page still shows its picture; a truncated one may not.
    failOn: "error",
  });
}

/** The size an image is shown at, from its header alone. */
async function readSize(image: Sharp): Promise<PageSize> {
  const { width, height } = (await image.metadata()).autoOrient;
  return { width, height };
}

interface GreyImage {
  pixels: Uint8Array;
  width: number;
  height: number;
}

/** Decode an image to greyscale, no larger than the hashes need. */
async function decodeGrey(image: Sharp): Promise<GreyImage> {
  const { data, info } = await image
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

/** How far the values of a greyscale image spread around their mean. */
function deviation(pixels: Uint8ClampedArray): number {
  let sum = 0;
  let squares = 0;
  for (const value of pixels) {
    sum += value;
    squares += value * value;
  }
  const mean = sum / pixels.length;
  return Math.sqrt(Math.max(0, squares / pixels.length - mean * mean));
}

/**
 * One bit per pixel of a `size`×`size` grid, given one column more: whether the
 * pixel to its right is brighter.
 */
function gradientHash(small: Uint8ClampedArray, size: number): bigint {
  let hash = 0n;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const at = y * (size + 1) + x;
      hash = (hash << 1n) | (small[at + 1] > small[at] ? 1n : 0n);
    }
  return hash;
}

function fingerprintOf(image: GreyImage, size: PageSize): Fingerprint {
  const small = resizeGrey(image, 9, 8);
  return {
    coarse: gradientHash(small, 8),
    fine: gradientHash(resizeGrey(image, 17, 16), 16),
    nearlyBlank: deviation(small) <= BLANK_MAX_DEVIATION,
    size,
  };
}

/** One image is decoded at a time, whatever asks for it. */
const decodeSlot = createSlots(1);

/** Fingerprints an image file. Rejects when it is not a picture that can be read. */
export type Fingerprinter = (bytes: Buffer) => Promise<Fingerprint>;
/** Reads the size of an image file without decoding it. Rejects as a `Fingerprinter` does. */
export type PageMeasurer = (bytes: Buffer) => Promise<PageSize>;

/**
 * Load the decoder; rejects when it cannot be loaded. Images are decoded one
 * at a time, on one thread: a large one takes hundreds of megabytes, and
 * decoding shares its four threads with file reads. Aborting `signal` decodes
 * no further image.
 */
export async function openFingerprinter(
  signal?: AbortSignal
): Promise<Fingerprinter> {
  const sharp = await loadDecoder();
  return (bytes) =>
    decodeSlot(async () => {
      signal?.throwIfAborted();
      const image = openImage(sharp, bytes);
      const size = await readSize(image);
      return fingerprintOf(await decodeGrey(image), size);
    });
}

/** Load the decoder to read image sizes only; rejects when it cannot be loaded. */
export async function openPageMeasurer(): Promise<PageMeasurer> {
  const sharp = await loadDecoder();
  return async (bytes) => readSize(openImage(sharp, bytes));
}

/** How many bits two hashes differ by. */
function distance(a: bigint, b: bigint): number {
  let bits = 0;
  for (let rest = a ^ b; rest; rest &= rest - 1n) bits++;
  return bits;
}

/** Whether two covers show the same picture; null when one is nearly blank, which no comparison can tell. */
export function sameCover(a: Fingerprint, b: Fingerprint): boolean | null {
  if (a.nearlyBlank || b.nearlyBlank) return null;
  return distance(a.coarse, b.coarse) <= COVER_MAX_DISTANCE;
}

/** Whether two inside pages show the same picture. A nearly blank page matches none. */
export const samePage = (a: Fingerprint, b: Fingerprint): boolean =>
  !a.nearlyBlank &&
  !b.nearlyBlank &&
  distance(a.coarse, b.coarse) <= PAGE_MAX_DISTANCE.coarse &&
  distance(a.fine, b.fine) <= PAGE_MAX_DISTANCE.fine;
