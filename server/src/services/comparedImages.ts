/**
 * The images an image comparison looks at, as fingerprints: those of galleries,
 * fetched from their Doujin Provider, and those of Owned Copies, read from
 * their archives. Each is fetched or read only when asked for and not known from
 * an earlier search (`storedFingerprints.ts`), tried twice, and null when it
 * still could not be had.
 */
import type { DoujinSource } from "../contracts/doujin.js";
import { typicalPageSize, type PageSize } from "../contracts/pageSize.js";
import { fetchCover } from "../downloader/coverFetch.js";
import { doujinProviders } from "../downloader/providers.js";
import {
  ImagesGoneError,
  ImagesRefusedError,
  type DoujinSearchResult,
  type SmallPage,
} from "../downloader/types.js";
import { readCoverImage, withPageImages } from "../lib/cbz.js";
import { onceEach } from "../lib/onceEach.js";
import { createSlots } from "../lib/slots.js";
import type {
  Fingerprint,
  Fingerprinter,
  PageMeasurer,
} from "./imageFingerprint.js";
import { sampledPositions } from "./pageSampling.js";
import type {
  FingerprintStore,
  ImageName,
  KnownImages,
} from "./storedFingerprints.js";

/** Images fetched at once from one Doujin Provider. */
const FETCHES_AT_ONCE = 4;
/** Archives read at once: library storage may be a slow share. */
const ARCHIVES_AT_ONCE = 2;

export type ComparedGallery = Pick<
  DoujinSearchResult,
  "source" | "galleryId" | "coverUrl"
>;

/** The Doujin Provider lists no such image, so nothing was asked for and nothing failed. */
export type NotOffered = "not-offered";

export interface GalleryImages {
  cover(): Promise<Fingerprint | NotOffered | null>;
  pages(): Promise<ComparedPages | NotOffered | null>;
  /**
   * The typical size of its pages, when `pages()` or an earlier search had them
   * listed and the Doujin Provider states sizes. Known once an image was asked for.
   */
  listedPageSize(): PageSize | undefined;
}
/** The pages of a gallery or an archive, each looked at when asked for. */
export interface ComparedPages {
  count: number;
  /** The page at a position, counted from 0. */
  page(position: number): Promise<Fingerprint | null>;
}

export interface CopyImages {
  cover(): Promise<Fingerprint | null>;
  /** Its sampled pages (`sampledPositions()`), and how many it has in all. */
  sampledPages(): Promise<SampledPages | null>;
  /**
   * What `look` makes of its pages, whichever it asks for; null when the archive
   * cannot be read. `look` runs again, from the start, once it asks for a page
   * no search has read yet: only then is the archive opened.
   */
  withPages<T>(look: (pages: ComparedPages) => Promise<T>): Promise<T | null>;
  /**
   * The typical size of its sampled pages: known once those were compared or an
   * earlier search measured them, and read from their headers otherwise. Null
   * when none of them could be read.
   */
  pageSize(): Promise<PageSize | null>;
}
/** The sampled pages of a gallery or an archive (`sampledPositions()`). */
export interface SampledPages {
  count: number;
  sampled: { position: number; fingerprint: Fingerprint | null }[];
}

/** What `read` gives, asked a second time when it gives nothing or fails transiently. */
async function triedTwice<T>(
  read: () => Promise<T | null>,
  signal?: AbortSignal
): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    try {
      const result = await read();
      if (result !== null) return result;
    } catch (error) {
      if (
        signal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      )
        throw error;
      if (
        error instanceof ImagesRefusedError ||
        error instanceof ImagesGoneError
      )
        return null;
    }
  }
  return null;
}

/** `ask`, asked once however often its answer is wanted. */
function once<T>(ask: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => (answer ??= ask());
}

/** The fingerprint `known` holds of an image, or else the one `ask` gives, kept from then on. */
async function knownOr(
  known: KnownImages,
  image: ImageName,
  ask: () => Promise<Fingerprint | null>
): Promise<Fingerprint | null> {
  const before = known.get(image);
  if (before) return before;
  const fingerprint = await ask();
  if (fingerprint) known.keep(image, fingerprint);
  return fingerprint;
}

/**
 * How the image requests of one query ended, each counted once whether or not
 * it was repeated. An image known from an earlier search was not asked for, so
 * it isn't counted: it says nothing about whether the Doujin Provider answers
 * now.
 */
export interface ImageRequests {
  /**
   * Requests the Doujin Provider answered for good: with an image, also when it
   * is of no use, such as one too large to compare, or by saying that it has no
   * such image or pages.
   */
  answered: number;
  /** Images, or lists of a gallery's pages, that it did not send however often they were asked for. */
  failed: number;
  /** Whether some of those failed because the Doujin Provider had too many requests. */
  refused: boolean;
}

export const noImageRequests = (): ImageRequests => ({
  answered: 0,
  failed: 0,
  refused: false,
});

/** The images of galleries, each request counted in `requests`. Aborting `signal` cancels the requests underway and sends no other. */
export function openGalleryImages(
  fingerprint: Fingerprinter,
  store: FingerprintStore,
  signal?: AbortSignal
): (gallery: ComparedGallery, requests: ImageRequests) => GalleryImages {
  const fetchSlot = onceEach((_source: DoujinSource) =>
    createSlots(FETCHES_AT_ONCE)
  );
  const fetched = async <T>(
    source: DoujinSource,
    requests: ImageRequests,
    ask: () => Promise<T | null>
  ): Promise<T | null> => {
    let refused = false;
    const answer = await fetchSlot(source)(() =>
      triedTwice(async () => {
        signal?.throwIfAborted();
        refused = false;
        try {
          return await ask();
        } catch (error) {
          refused = error instanceof ImagesRefusedError;
          throw error;
        }
      }, signal)
    );
    if (refused) requests.refused = true;
    return answer;
  };
  const image = async (
    source: DoujinSource,
    url: string,
    requests: ImageRequests
  ) => {
    const limit = doujinProviders[source].imageLimit;
    let outcome: "answered" | "failed" | undefined;
    const print = await fetched(source, requests, async () => {
      outcome ??= "failed";
      await limit?.turn(signal);
      const answer = await fetchCover(url, signal, {
        cancelFetch: true,
        keep: false,
      });
      if (!answer.ok && answer.reason === "rate-limited") {
        limit?.refused();
        throw new ImagesRefusedError(answer.error);
      }
      // An image too large or damaged was sent all the same, and one that is
      // gone won't be: asking again on another day brings nothing else.
      if (
        answer.ok ||
        answer.reason === "too-large" ||
        answer.reason === "gone"
      )
        outcome = "answered";
      // An address that is never fetched asked the Doujin Provider for nothing.
      else if (answer.reason === "not-allowed") outcome = undefined;
      return answer.ok ? fingerprint(answer.bytes) : null;
    });
    if (outcome) requests[outcome]++;
    return print;
  };
  return ({ source, galleryId, coverUrl }, requests) => {
    const provider = doujinProviders[source];
    let known: KnownImages | undefined;
    const images = once(
      async () => (known = await store.gallery(source, galleryId))
    );
    const listed = once(async () => {
      let gone = false;
      const pages = await fetched<SmallPage[] | NotOffered>(
        source,
        requests,
        async () => {
          gone = false;
          try {
            return (
              (await provider.getSmallPages?.(galleryId, signal)) ??
              "not-offered"
            );
          } catch (error) {
            gone = error instanceof ImagesGoneError;
            throw error;
          }
        }
      );
      // A list that arrives is no image yet, so it doesn't count.
      if (!pages) requests[gone ? "answered" : "failed"]++;
      else if (pages !== "not-offered") {
        const kept = await images();
        kept.countPages(pages.length);
        const pageSize = typicalPageSize(
          pages.map((page) => page.pageSize ?? {})
        );
        if (pageSize) kept.keepPageSize(pageSize);
      }
      return pages;
    });
    /** One image: known, or else fetched from the address `find` gives. */
    const see = async (
      name: ImageName,
      find: () => Promise<string | null>
    ): Promise<Fingerprint | null> => {
      return knownOr(await images(), name, async () => {
        const url = await find();
        return url === null ? null : image(source, url, requests);
      });
    };
    return {
      listedPageSize: () => known?.pageSize ?? undefined,
      cover: once(async () => {
        if (!coverUrl && !(await images()).get("cover")) return "not-offered";
        return see("cover", async () =>
          coverUrl ? (provider.smallCoverUrl?.(coverUrl) ?? coverUrl) : null
        );
      }),
      pages: once(async () => {
        let count = (await images()).pageCount;
        if (count === null) {
          const pages = await listed();
          if (!pages || pages === "not-offered") return pages;
          count = pages.length;
        }
        return {
          count,
          page: onceEach((position) =>
            see(position, async () => {
              // Listed only now when every page looked at before was known.
              const pages = await listed();
              if (!pages || pages === "not-offered") return null;
              return pages.at(position)?.url ?? null;
            })
          ),
        };
      }),
    };
  };
}

/** The sampled pages of an archive when all of them are known, so it need not be opened. */
function knownSample(known: KnownImages): SampledPages | null {
  if (known.pageCount === null) return null;
  const sampled: SampledPages["sampled"] = [];
  for (const position of sampledPositions(known.pageCount)) {
    const fingerprint = known.get(position);
    if (!fingerprint) return null;
    sampled.push({ position, fingerprint });
  }
  return { count: known.pageCount, sampled };
}

/** Asked for a page that no search has read yet. */
class PageNotKnown extends Error {}

/** What `look` makes of the pages already known; null when it asks for another. */
async function lookAtKnown<T>(
  known: KnownImages,
  look: (pages: ComparedPages) => Promise<T>
): Promise<T | null> {
  if (known.pageCount === null) return null;
  try {
    return await look({
      count: known.pageCount,
      page: async (position) => {
        const fingerprint = known.get(position);
        if (!fingerprint) throw new PageNotKnown();
        return fingerprint;
      },
    });
  } catch (error) {
    if (error instanceof PageNotKnown) return null;
    throw error;
  }
}

/**
 * The images of Owned Copies, by archive path; each is read at most once per
 * search, and not at all when an earlier one read it and the archive's change
 * stamp (`stampOf`) is still the same. Aborting `signal` reads no other.
 */
export function openCopyImages(
  fingerprint: Fingerprinter,
  measure: PageMeasurer,
  store: FingerprintStore,
  stampOf: (archivePath: string) => string | undefined,
  signal?: AbortSignal
): (archivePath: string) => CopyImages {
  const archiveSlot = createSlots(ARCHIVES_AT_ONCE);
  const reading = <T>(read: () => Promise<T | null>): Promise<T | null> =>
    archiveSlot(() =>
      triedTwice(async () => {
        signal?.throwIfAborted();
        return read();
      }, signal)
    );
  return onceEach((archivePath) => {
    const images = once(() => store.archive(archivePath, stampOf(archivePath)));
    /** What `see` makes of each sampled page; null for one that cannot be read. */
    const sample = <T>(
      known: KnownImages,
      see: (position: number, read: () => Promise<Buffer>) => Promise<T | null>
    ) =>
      reading(() =>
        withPageImages(archivePath, async ({ count, read }) => {
          known.countPages(count);
          const sampled: { position: number; seen: T | null }[] = [];
          // One after another, so one page is held in memory at a time.
          for (const position of sampledPositions(count)) {
            signal?.throwIfAborted();
            sampled.push({
              position,
              seen: await see(position, () => read(position)),
            });
          }
          return { count, sampled };
        })
      );
    let compared: Promise<SampledPages | null> | undefined;
    const comparePages = async (): Promise<SampledPages | null> => {
      const known = await images();
      const before = knownSample(known);
      if (before) return before;
      const pages = await sample(known, (position, read) =>
        knownOr(known, position, () =>
          triedTwice(async () => fingerprint(await read()), signal)
        )
      );
      return (
        pages && {
          count: pages.count,
          sampled: pages.sampled.map(({ position, seen }) => ({
            position,
            fingerprint: seen,
          })),
        }
      );
    };
    /** The sizes of the sampled pages: of those compared, or else from their headers. */
    const pageSizes = async (known: KnownImages) => {
      const pages = compared ? await compared : knownSample(known);
      if (pages) return pages.sampled.map((page) => page.fingerprint?.size);
      const measured = await sample(known, (_position, read) =>
        triedTwice(async () => measure(await read()), signal)
      );
      return measured?.sampled.map((page) => page.seen) ?? [];
    };
    return {
      cover: once(async () =>
        knownOr(await images(), "cover", () =>
          reading(async () => {
            const page = await readCoverImage(archivePath);
            return page && fingerprint(page.data);
          })
        )
      ),
      sampledPages: () => (compared ??= comparePages()),
      withPages: async (look) => {
        const known = await images();
        const before = await lookAtKnown(known, look);
        if (before !== null) return before;
        return reading(() =>
          withPageImages(archivePath, ({ count, read }) => {
            known.countPages(count);
            // One after another, so one page is held in memory at a time.
            const inTurn = createSlots(1);
            return look({
              count,
              page: onceEach((position) =>
                inTurn(() => {
                  signal?.throwIfAborted();
                  return knownOr(known, position, () =>
                    triedTwice(
                      async () => fingerprint(await read(position)),
                      signal
                    )
                  );
                })
              ),
            });
          })
        );
      },
      pageSize: once(async () => {
        const known = await images();
        if (known.pageSize) return known.pageSize;
        const sizes = await pageSizes(known);
        const size = typicalPageSize(sizes.map((page) => page ?? {}));
        if (size) known.keepPageSize(size);
        return size ?? null;
      }),
    };
  });
}
