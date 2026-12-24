/**
 * The images an image comparison looks at, as fingerprints: those of galleries,
 * fetched from their Doujin Provider, and those of Owned Copies, read from
 * their archives. Each is fetched or read only when asked for, tried twice, and
 * null when it still could not be had.
 */
import type { DoujinSource } from "../contracts/doujin.js";
import { typicalPageSize, type PageSize } from "../contracts/pageSize.js";
import { fetchCover } from "../downloader/coverFetch.js";
import { doujinProviders } from "../downloader/providers.js";
import type { DoujinSearchResult, SmallPage } from "../downloader/types.js";
import { readCoverImage, withPageImages } from "../lib/cbz.js";
import { createSlots } from "../lib/slots.js";
import type {
  Fingerprint,
  Fingerprinter,
  PageMeasurer,
} from "./imageFingerprint.js";
import { sampledPositions } from "./pageSampling.js";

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

/** One gallery's images. */
export interface GalleryImages {
  cover(): Promise<Fingerprint | NotOffered | null>;
  pages(): Promise<GalleryPages | NotOffered | null>;
}
export interface GalleryPages {
  count: number;
  /** The page at a position, counted from 0. */
  page(position: number): Promise<Fingerprint | null>;
}

/** One Owned Copy's images. */
export interface CopyImages {
  cover(): Promise<Fingerprint | null>;
  /** Its sampled pages (`sampledPositions()`), and how many it has in all. */
  sampledPages(): Promise<CopyPages | null>;
  /**
   * The typical size of its sampled pages: known once those were compared, and
   * read from their headers otherwise. Null when none of them could be read.
   */
  pageSize(): Promise<PageSize | null>;
}
export interface CopyPages {
  count: number;
  sampled: { position: number; fingerprint: Fingerprint | null }[];
}

/** What `read` gives, asked a second time when it gives nothing or fails. */
async function triedTwice<T>(read: () => Promise<T | null>): Promise<T | null> {
  const attempt = () => read().catch(() => null);
  return (await attempt()) ?? attempt();
}

/** `ask`, asked once however often its answer is wanted. */
function once<T>(ask: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => (answer ??= ask());
}

/** What `make` gives for a key, made once. */
function onceEach<K, V>(make: (key: K) => V): (key: K) => V {
  const made = new Map<K, V>();
  return (key) => {
    let value = made.get(key);
    if (value === undefined) {
      value = make(key);
      made.set(key, value);
    }
    return value;
  };
}

/** How the image requests of one query ended, each counted once whether or not it was repeated. */
export interface ImageRequests {
  /** Images the Doujin Provider sent, also when they are of no use, such as one too large to compare. */
  answered: number;
  /** Images, or lists of a gallery's pages, that it did not send however often they were asked for. */
  failed: number;
}

/** The images of galleries, each request counted in `requests`. Aborting `signal` cancels the requests underway and sends no other. */
export function openGalleryImages(
  fingerprint: Fingerprinter,
  signal?: AbortSignal
): (gallery: ComparedGallery, requests: ImageRequests) => GalleryImages {
  const fetchSlot = onceEach((_source: DoujinSource) =>
    createSlots(FETCHES_AT_ONCE)
  );
  const fetched = <T>(
    source: DoujinSource,
    ask: () => Promise<T | null>
  ): Promise<T | null> =>
    fetchSlot(source)(() =>
      triedTwice(async () => {
        signal?.throwIfAborted();
        return ask();
      })
    );
  const image = async (
    source: DoujinSource,
    url: string,
    requests: ImageRequests
  ) => {
    let outcome: keyof ImageRequests | undefined;
    const print = await fetched(source, async () => {
      outcome ??= "failed";
      const answer = await fetchCover(url, signal, { cancelFetch: true });
      // An image too large or damaged was sent all the same: asking again on
      // another day brings nothing else.
      if (answer.ok || answer.reason === "too-large") outcome = "answered";
      // An address that is never fetched asked the Doujin Provider for nothing.
      else if (answer.reason === "not-allowed") outcome = undefined;
      return answer.ok ? fingerprint(answer.bytes) : null;
    });
    if (outcome) requests[outcome]++;
    return print;
  };
  return ({ source, galleryId, coverUrl }, requests) => {
    const provider = doujinProviders[source];
    return {
      cover: once(async () =>
        coverUrl
          ? image(
              source,
              provider.smallCoverUrl?.(coverUrl) ?? coverUrl,
              requests
            )
          : "not-offered"
      ),
      pages: once(async () => {
        const pages = await fetched<SmallPage[] | NotOffered>(
          source,
          async () =>
            provider.getSmallPages?.(galleryId, signal) ?? "not-offered"
        );
        // A list that arrives is no image yet, so only its failure counts.
        if (!pages) requests.failed++;
        if (!pages || pages === "not-offered") return pages;
        return {
          count: pages.length,
          page: onceEach((position) =>
            image(source, pages[position].url, requests)
          ),
        };
      }),
    };
  };
}

/**
 * The images of Owned Copies, by archive path; each is read at most once per
 * search. Aborting `signal` reads no other.
 */
export function openCopyImages(
  fingerprint: Fingerprinter,
  measure: PageMeasurer,
  signal?: AbortSignal
): (archivePath: string) => CopyImages {
  const archiveSlot = createSlots(ARCHIVES_AT_ONCE);
  const reading = <T>(read: () => Promise<T | null>): Promise<T | null> =>
    archiveSlot(() =>
      triedTwice(async () => {
        signal?.throwIfAborted();
        return read();
      })
    );
  /** What `look` makes of each sampled page; null for one that cannot be read. */
  const sample = <T>(archivePath: string, look: (page: Buffer) => Promise<T>) =>
    reading(() =>
      withPageImages(archivePath, async ({ count, read }) => {
        const sampled: { position: number; seen: T | null }[] = [];
        // One after another, so one page is held in memory at a time.
        for (const position of sampledPositions(count)) {
          signal?.throwIfAborted();
          sampled.push({
            position,
            seen: await triedTwice(async () => look(await read(position))),
          });
        }
        return { count, sampled };
      })
    );
  return onceEach((archivePath) => {
    let compared: Promise<CopyPages | null> | undefined;
    return {
      cover: once(() =>
        reading(async () => {
          const page = await readCoverImage(archivePath);
          return page && fingerprint(page.data);
        })
      ),
      sampledPages: () =>
        (compared ??= sample(archivePath, fingerprint).then(
          (pages) =>
            pages && {
              count: pages.count,
              sampled: pages.sampled.map(({ position, seen }) => ({
                position,
                fingerprint: seen,
              })),
            }
        )),
      pageSize: once(async () => {
        const sizes = compared
          ? (await compared)?.sampled.map((page) => page.fingerprint?.size)
          : (await sample(archivePath, measure))?.sampled.map(
              (page) => page.seen
            );
        return typicalPageSize(sizes?.map((size) => size ?? {}) ?? []) ?? null;
      }),
    };
  });
}
