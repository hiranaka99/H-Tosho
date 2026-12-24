import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "../db/index.js";
import { errnoCode } from "../contracts/guards.js";
import { toUint8Array } from "../lib/httpCompress.js";
import {
  isGone,
  mapLimit,
  readBodyWithCap,
  SizeCapError,
} from "../lib/http.js";
import { awaitWithSignal } from "../providers/lookupCache.js";
import {
  HITOMI_CDN,
  HITOMI_IMAGE_HOST,
  refreshHitomiImageUrl,
  routeHitomiImageUrl,
} from "./hitomi.js";
import { detectImageFormat } from "./ehentaiClient.js";
import { EHENTAI_COVER_HOSTS } from "../contracts/doujinProviders/ehentai.js";
import { ehentaiPreviewBytes, isEhentaiViewerUrl } from "./ehentai.js";

/**
 * Validated cover fetching: the rules the `/media` proxy route serves covers
 * under, shared with server code that needs a cover's bytes (`fetchCover`).
 *
 * Hitomi's image CDN (`gold-usergeneratedcontent.net`) rejects requests that do
 * not carry a `hitomi.la` Referer (it answers 404). MangaDex's cover CDN
 * (`uploads.mangadex.org`) does the opposite: it answers third-party Referers
 * (anything other than mangadex.org or the literal hostname "localhost") with
 * a placeholder promo card instead of the cover — including 127.0.0.1 and LAN
 * addresses, so the app only renders covers when opened via http://localhost.
 * Browsers cannot attach (or omit) such Referers on cross-origin `<img>` loads,
 * so these images are fetched by the server with the headers each CDN
 * requires.
 *
 * Security: fetching a caller-supplied URL is an SSRF surface by construction.
 * Targets are therefore restricted to an explicit host allowlist, IP literals
 * are rejected, and every redirect hop is re-validated against the allowlist.
 * Response bodies are capped so a hostile or misbehaving upstream cannot pin
 * unbounded memory, and only sniffed or declared raster types are returned.
 */

interface Media {
  type: string;
  buf: Buffer;
  digest: Buffer;
}

async function withDigest(type: string, buf: Buffer): Promise<Media> {
  const digest = await crypto.subtle.digest("SHA-1", toUint8Array(buf));
  return { type, buf, digest: Buffer.from(digest) };
}

/**
 * In-memory LRU cache of proxied image bytes so repeated renders don't re-fetch
 * the CDN. Keep the disk path so hits can update recency without hashing the URL.
 */
const cache = new Map<string, { at: number; file: string; media: Media }>();
let cacheBytes = 0;
interface InflightMedia {
  promise: Promise<MediaResult>;
  controller: AbortController;
  waiters: number;
}
const inflight = new Map<string, InflightMedia>();
const CACHE_TTL_MS = 60 * 60_000; // covers are stable once a gallery exists
/**
 * Enough entries for several pages of cover grids across tabs; the total byte
 * budget still bounds memory when covers are large.
 */
const CACHE_MAX = 500;
/** Cache holds realistic cover sizes only (a few MB at most per file). */
const CACHE_MAX_BYTES = 2 * 1024 * 1024;
const CACHE_TOTAL_MAX_BYTES = 64 * 1024 * 1024;
/** Hard cap on any single proxied response (covers never approach this). */
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** Max redirect hops followed (each hop is re-validated against the allowlist). */
const MAX_REDIRECTS = 5;
const UPSTREAM_TIMEOUT_MS = 20_000;
// Disk layer under the data dir so cover bytes survive restarts and hold far
// more entries than memory. Covers are immutable once a gallery exists, so
// the TTL is long. The layer has a total byte budget: once it is exceeded,
// eviction removes the least recently accessed entries until it fits.
const MEDIA_CACHE_DIR = path.join(DATA_DIR, "media-cache");
const DISK_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_DISK_MAX_BYTES = 256 * 1024 * 1024;
/** Sweep at least this often, so expired entries are removed even under budget. */
const DISK_SWEEP_INTERVAL_MS = 10 * 60_000;
let mediaCacheDirReady = false;
let lastDiskEvictAt = 0;
let diskEvictRunning: Promise<void> | null = null;
/** Background disk-cache work (writes, access bumps, eviction) still running. */
const diskPending = new Set<Promise<unknown>>();

/** Run disk-cache work in the background without failing the request. */
function inBackground(work: Promise<unknown>): void {
  const tracked = work.catch(() => undefined);
  diskPending.add(tracked);
  void tracked.finally(() => diskPending.delete(tracked));
}

/**
 * Resolve once the cover cache's background disk work has finished, so tests
 * can observe a settled cache. Requests never wait for it.
 */
export async function coverCacheSettled(): Promise<void> {
  while (diskPending.size > 0) await Promise.all(diskPending);
}

/**
 * Hosts allowed as /media targets. A target host matches when it equals an
 * entry or is a subdomain of one. Exact-name matching keeps this a closed set:
 * IP literals, other CDNs, and internal service names all fail.
 */
const ALLOWED_HOSTS = ["uploads.mangadex.org", HITOMI_CDN];
const NHENTAI_CDN_HOST = /^[it]\d+\.nhentai\.net$/i;
/** E-Hentai cover CDN hosts (hotlink-protected: they need a family Referer). */
const EH_COVER_HOSTS = new Set(EHENTAI_COVER_HOSTS);

function isEhentaiCoverHost(hostname: string): boolean {
  return EH_COVER_HOSTS.has(hostname.toLowerCase());
}

function isAllowedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (!h || h.includes(":")) return false; // reject empty and IPv6-literal hosts
  if (EH_COVER_HOSTS.has(h)) return true;
  // Family hosts are only admitted for well-formed viewer references; the
  // route resolves those server-side and never fetches them generically.
  if (h === "e-hentai.org" || h === "exhentai.org") return true;
  return (
    ALLOWED_HOSTS.some((a) => h === a || h.endsWith("." + a)) ||
    NHENTAI_CDN_HOST.test(h)
  );
}

/**
 * Raster types the proxy may serve. Everything it returns is same-origin, so
 * an upstream answering with HTML or SVG must never pass through: that would
 * run script on the app's origin with the viewer's session.
 */
const SAFE_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/jxl",
  "image/heic",
  "image/heif",
  "image/bmp",
]);

/** Identify a raster image from its leading bytes (null when unrecognized). */
function sniffImageType(buf: Buffer): string | null {
  const format = detectImageFormat(buf);
  if (format)
    return format === "jpg"
      ? "image/jpeg"
      : format === "png"
        ? "image/png"
        : format === "gif"
          ? "image/gif"
          : "image/webp";
  if (buf.length >= 12 && buf.toString("latin1", 4, 8) === "ftyp") {
    const brand = buf.toString("latin1", 8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (
      brand === "heic" ||
      brand === "heix" ||
      brand === "hevc" ||
      brand === "heim" ||
      brand === "heis"
    )
      return "image/heic";
    if (brand === "mif1" || brand === "msf1") return "image/heif";
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0x0a) return "image/jxl";
  if (
    buf.length >= 12 &&
    buf.readUInt32BE(0) === 0x0c &&
    buf.toString("latin1", 4, 8) === "JXL "
  )
    return "image/jxl";
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  return null;
}

/**
 * The content type to serve for proxied bytes: a declared raster type is
 * kept (served with nosniff, so it can never be reinterpreted); anything else
 * — HTML, SVG, missing — is replaced by the sniffed format or rejected.
 */
export function safeMediaType(
  declared: string | null | undefined,
  buf: Buffer
): string | null {
  const base = (declared ?? "").split(";", 1)[0].trim().toLowerCase();
  if (SAFE_IMAGE_TYPES.has(base)) return base;
  return sniffImageType(buf);
}

function isHttpUrl(u: URL): boolean {
  return u.protocol === "https:" || u.protocol === "http:";
}

function getCached(key: string): Media | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    cacheBytes -= hit.media.buf.length;
    return null;
  }
  // Promote to MRU.
  cache.delete(key);
  cache.set(key, hit);
  touchDisk(hit.file);
  return hit.media;
}

function setCached(key: string, file: string, media: Media): void {
  const { buf } = media;
  if (buf.length > CACHE_MAX_BYTES) return;
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cacheBytes -= existing.media.buf.length;
  }
  while (
    cache.size >= CACHE_MAX ||
    (cacheBytes + buf.length > CACHE_TOTAL_MAX_BYTES && cache.size > 0)
  ) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) cacheBytes -= oldest.media.buf.length;
  }
  cache.set(key, { at: Date.now(), file, media });
  cacheBytes += buf.length;
}

const HITOMI_IMAGE_PATH = /\/([0-9a-f]{64})\.([a-z0-9]{2,5})$/i;

/**
 * Cache identity for a proxy target. Hitomi image URLs embed gg.js's rotating
 * base-path prefix (and a routing subdomain), so the same `<hash>.<ext>` image
 * appears under many URLs over a day; keying on the content hash keeps the
 * L1/L2 caches effective across rotations. Everything else keys on the URL.
 */
function mediaCacheKey(target: string, parsed: URL): string {
  if (HITOMI_IMAGE_HOST.test(parsed.hostname)) {
    const match = HITOMI_IMAGE_PATH.exec(parsed.pathname);
    if (match)
      return `hitomi:${match[1].toLowerCase()}.${match[2].toLowerCase()}`;
  }
  return target;
}

function diskFile(key: string): string {
  return path.join(
    MEDIA_CACHE_DIR,
    createHash("sha256").update(key, "utf8").digest("hex")
  );
}

/** Skip access-time bumps for entries touched within this window. */
const DISK_TOUCH_INTERVAL_MS = 60_000;
/** Packed header: magic, 2-byte BE MIME length, MIME, then the SHA-1 digest in v2. */
const MEDIA_MAGIC = Buffer.from("HTMC\x02");
const MEDIA_MAGIC_V1 = Buffer.from("HTMC\x01");
const DIGEST_BYTES = 20;

/** L2 lookup: read a cached cover from disk (missing/expired → null). */
async function getFromDisk(file: string): Promise<Media | null> {
  try {
    const entry = await diskEntry(file);
    if (Date.now() - entry.writtenAt > DISK_TTL_MS) {
      await removeDiskEntry(file, entry);
      return null;
    }
    const raw = await fs.readFile(file).catch((error: unknown) => {
      if (errnoCode(error) === "ENOENT") forgetDiskEntry(file, entry);
      throw error;
    });
    const magic = raw.subarray(0, 5);
    let media: Media;
    if (magic.equals(MEDIA_MAGIC) || magic.equals(MEDIA_MAGIC_V1)) {
      if (raw.length < 7) return null;
      const end = 7 + raw.readUInt16BE(5);
      if (end > raw.length) return null;
      const type = raw.toString("utf8", 7, end) || "image/jpeg";
      if (magic.equals(MEDIA_MAGIC)) {
        if (end + DIGEST_BYTES > raw.length) return null;
        touchDisk(file);
        return {
          type,
          digest: raw.subarray(end, end + DIGEST_BYTES),
          buf: raw.subarray(end + DIGEST_BYTES),
        };
      }
      media = await withDigest(type, raw.subarray(end));
    } else {
      const type = await fs.readFile(file + ".type", "utf8").catch(() => "");
      media = await withDigest(type.trim() || "image/jpeg", raw);
    }
    inBackground(migrateLegacyEntry(file, media, new Date(entry.writtenAt)));
    return media;
  } catch {
    return null;
  }
}

/** Record an access on a disk entry, keeping its write time (mtime) for the TTL. */
function touchDisk(file: string): void {
  const entry = diskEntries.get(file);
  if (!entry) return;
  const now = Date.now();
  if (now - entry.touchedAt > DISK_TOUCH_INTERVAL_MS) {
    entry.touchedAt = now;
    inBackground(fs.utimes(file, new Date(now), new Date(entry.writtenAt)));
  }
  entry.usedAt = now;
}

/**
 * The disk layer's total byte budget. `HTOSHO_COVER_CACHE_MAX_BYTES` overrides
 * the 256 MB default (tests use it to exercise eviction with small covers).
 */
function diskMaxBytes(): number {
  const v = Number(process.env.HTOSHO_COVER_CACHE_MAX_BYTES);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_DISK_MAX_BYTES;
}

interface DiskEntry {
  size: number;
  writtenAt: number;
  usedAt: number;
  touchedAt: number;
}

const diskEntries = new Map<string, DiskEntry>();
let diskBytes = 0;
let diskIndexed = false;

function rememberDiskEntry(file: string, entry: DiskEntry): void {
  diskBytes += entry.size - (diskEntries.get(file)?.size ?? 0);
  diskEntries.set(file, entry);
}

function forgetDiskEntry(file: string, entry: DiskEntry): void {
  if (diskEntries.get(file) !== entry) return;
  diskEntries.delete(file);
  diskBytes -= entry.size;
}

async function diskEntry(file: string): Promise<DiskEntry> {
  const known = diskEntries.get(file);
  if (known) return known;
  const st = await fs.stat(file);
  // A concurrent write or lookup may have installed a newer entry.
  const current = diskEntries.get(file);
  if (current) return current;
  const entry = {
    size: st.size,
    writtenAt: st.mtimeMs,
    usedAt: Math.max(st.atimeMs, st.mtimeMs),
    touchedAt: st.atimeMs,
  };
  rememberDiskEntry(file, entry);
  return entry;
}

async function removeDiskEntry(file: string, entry: DiskEntry): Promise<void> {
  if (diskEntries.get(file) !== entry) return;
  await fs.rm(file, { force: true });
  forgetDiskEntry(file, entry);
  await fs.rm(file + ".type", { force: true });
}

/** Populate missing metadata once. Reads and writes during startup already
 * have current timestamps and must not be double-counted or overwritten. */
async function indexDiskCache(): Promise<void> {
  await fs.mkdir(MEDIA_CACHE_DIR, { recursive: true });
  const previous = [...diskEntries];
  const names = new Set(await fs.readdir(MEDIA_CACHE_DIR));
  for (const [file, entry] of previous) {
    if (!names.has(path.basename(file))) forgetDiskEntry(file, entry);
  }
  await mapLimit([...names], 16, async (name) => {
    if (name.endsWith(".tmp")) return;
    const file = path.join(MEDIA_CACHE_DIR, name);
    if (name.endsWith(".type")) {
      if (!names.has(name.slice(0, -5))) await fs.rm(file, { force: true });
      return;
    }
    await diskEntry(file).catch(() => undefined);
  });
  diskIndexed = true;
}

/** Only deletions touch the filesystem once the index has been populated. */
async function trimDiskCache(): Promise<void> {
  const now = Date.now();
  const budget = diskMaxBytes();
  const doomed: [string, DiskEntry][] = [];
  const kept: [string, DiskEntry][] = [];
  let total = diskBytes;
  for (const pair of diskEntries) {
    if (now - pair[1].writtenAt > DISK_TTL_MS) {
      doomed.push(pair);
      total -= pair[1].size;
    } else {
      kept.push(pair);
    }
  }
  if (total > budget) {
    kept.sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const pair of kept) {
      doomed.push(pair);
      total -= pair[1].size;
      if (total <= budget * 0.8) break;
    }
  }
  await mapLimit(doomed, 16, ([file, entry]) => removeDiskEntry(file, entry));
}

function evictDiskCache(): void {
  if (diskEvictRunning || startupSweepPending) return;
  if (
    diskIndexed &&
    diskBytes <= diskMaxBytes() &&
    Date.now() - lastDiskEvictAt < DISK_SWEEP_INTERVAL_MS
  )
    return;
  diskEvictRunning = (async () => {
    try {
      if (!diskIndexed) await indexDiskCache();
      // Writes can land while old files are being removed.
      do {
        await trimDiskCache();
      } while (diskBytes > diskMaxBytes());
    } finally {
      lastDiskEvictAt = Date.now();
      diskEvictRunning = null;
    }
  })();
  inBackground(diskEvictRunning);
}

/**
 * Atomically write one packed entry (header, content type, bytes), recording
 * an access now and `writtenAt` as the write time the TTL counts from.
 */
async function writePacked(
  file: string,
  media: Media,
  writtenAt: Date
): Promise<void> {
  const suffix = `.${randomUUID()}.tmp`;
  const typeBuf = Buffer.from(media.type, "utf8");
  const header = Buffer.allocUnsafe(7);
  MEDIA_MAGIC.copy(header, 0);
  header.writeUInt16BE(typeBuf.length, 5);
  const packed = Buffer.concat([header, typeBuf, media.digest, media.buf]);
  try {
    await fs.writeFile(file + suffix, packed);
    await fs.utimes(file + suffix, new Date(), writtenAt);
    await fs.rename(file + suffix, file);
  } catch (error) {
    await fs.rm(file + suffix, { force: true });
    throw error;
  }
  rememberDiskEntry(file, {
    size: packed.length,
    writtenAt: writtenAt.getTime(),
    usedAt: Date.now(),
    touchedAt: Date.now(),
  });
  evictDiskCache();
}

/**
 * Fold a legacy entry (v1 packed or raw bytes plus a `.type` sidecar)
 * into the packed format and drop its sidecar. The write time is kept, so the
 * entry expires when it would have.
 */
async function migrateLegacyEntry(
  file: string,
  media: Media,
  writtenAt: Date
): Promise<void> {
  await writePacked(file, media, writtenAt);
  await fs.rm(file + ".type", { force: true });
}

/**
 * How long after boot the first disk sweep waits, so its full directory scan
 * does not compete with the first cover grids being served.
 */
const STARTUP_SWEEP_DELAY_MS = 45_000;
/** Set while the deferred startup sweep is scheduled: writes leave sweeping to it. */
let startupSweepPending = false;

/**
 * Schedule the disk cache's first sweep for shortly after boot. Until it runs,
 * cover writes do not start a sweep of their own. Returns a cancel function.
 */
export function scheduleCoverCacheSweep(
  delayMs = STARTUP_SWEEP_DELAY_MS
): () => void {
  startupSweepPending = true;
  const timer = setTimeout(() => {
    startupSweepPending = false;
    diskIndexed = false;
    evictDiskCache();
  }, delayMs);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
    startupSweepPending = false;
  };
}

/** L2 store (best-effort): write bytes + content-type atomically, sweep once over budget. */
async function setDisk(file: string, media: Media): Promise<void> {
  if (media.buf.length > CACHE_MAX_BYTES) return;
  try {
    if (!mediaCacheDirReady) {
      await fs.mkdir(MEDIA_CACHE_DIR, { recursive: true });
      mediaCacheDirReady = true;
    }
    // Stamp write and access with the clock the TTL and eviction compare
    // against, so every entry is aged on one clock. A legacy `.type` sidecar
    // left for this key is not removed here: eviction removes it with the entry.
    await writePacked(file, media, new Date());
  } catch {
    mediaCacheDirReady = false;
    /* disk cache is best-effort; never fail a proxied request over it */
  }
}

/**
 * Per-host Referer policy for proxied fetches. `undefined` means send no
 * Referer at all — required for MangaDex, whose CDN serves a placeholder card
 * to any third-party Referer (including 127.0.0.1 / LAN origins).
 */
function refererForHost(hostname: string): string | undefined {
  if (hostname === "uploads.mangadex.org") return undefined;
  if (NHENTAI_CDN_HOST.test(hostname)) return "https://nhentai.net/";
  if (isEhentaiCoverHost(hostname))
    // Covers never carry the session; ExHentai thumbnails get their own site.
    return hostname.toLowerCase().endsWith(".exhentai.org")
      ? "https://exhentai.org/"
      : "https://e-hentai.org/";
  return "https://hitomi.la/";
}

/** Fetch headers for one hop, based on that hop's host. */
function hopHeaders(hostname: string): Record<string, string> {
  const referer = refererForHost(hostname);
  return {
    // MangaDex challenges browser identities with HTTP 403. Identify our
    // server as an application so public cover downloads remain accessible.
    "User-Agent":
      hostname === "uploads.mangadex.org"
        ? "H-Tosho/1.0"
        : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 H-Tosho/1.0",
    ...(referer ? { Referer: referer } : {}),
    Accept: "image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8",
  };
}

/**
 * Follow redirects manually, re-validating every hop's target against the
 * allowlist (a redirect from an allowed CDN to an internal host must not be
 * followed). Throws on disallowed targets or when the hop budget is exceeded.
 */
async function fetchWithValidatedRedirects(
  start: URL,
  signal: AbortSignal
): Promise<Response> {
  let current = start;
  for (let hop = 0; ; hop++) {
    const res = await fetch(current, {
      headers: hopHeaders(current.hostname),
      redirect: "manual",
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      ]),
    });
    if (res.status >= 300 && res.status < 400) {
      discardBody(res);
      const loc = res.headers.get("location");
      if (!loc || hop >= MAX_REDIRECTS) throw new Error("Too many redirects");
      const next = new URL(loc, current);
      if (
        !isHttpUrl(next) ||
        !isAllowedHost(next.hostname) ||
        (start.hostname === "uploads.mangadex.org" &&
          next.hostname !== start.hostname)
      )
        throw new Error("Redirect to disallowed host");
      if (
        (next.hostname === "e-hentai.org" ||
          next.hostname === "exhentai.org") &&
        !isEhentaiViewerUrl(next)
      )
        throw new Error("Redirect to disallowed host");
      current = next;
      continue;
    }
    return res;
  }
}

/** Release an unread response body so undici can reuse the connection. */
function discardBody(res: Response): void {
  void res.body?.cancel().catch(() => undefined);
}

export interface FetchCoverOptions {
  /** Aborting the signal cancels the fetch, once nobody else waits for the image. */
  cancelFetch?: boolean;
  /**
   * False leaves the image out of the caches unless it is there already: for a
   * caller that looks at it once, so that it pushes out no cover a page shows.
   */
  keep?: boolean;
}

/**
 * Why an image can't be had:
 * `too-large`: it is over the size cap, and will be next time.
 * `rate-limited`: the host had too many requests; ask less often.
 * `gone`: the host has no such image.
 */
type MediaFailure = "too-large" | "rate-limited" | "gone" | "unavailable";

type MediaResult =
  ({ ok: true } & Media) | { ok: false; reason: MediaFailure; error: string };

const unavailable = (error: string): MediaResult => ({
  ok: false,
  reason: "unavailable",
  error,
});
const failureOf = (status: number): MediaFailure => {
  if (status === 429) return "rate-limited";
  return isGone(status) ? "gone" : "unavailable";
};
const TOO_LARGE: MediaResult = {
  ok: false,
  reason: "too-large",
  error: "Response too large",
};

/** Parse and allowlist-check a proxy target; null when it must not be fetched. */
function validTarget(target: string | null): URL | null {
  if (!target) return null;
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return null;
  }
  if (!isHttpUrl(parsed) || !isAllowedHost(parsed.hostname)) return null;
  // Family hosts are only ever served as viewer references (resolved
  // server-side below); any other family path is rejected, not proxied.
  if (
    (parsed.hostname === "e-hentai.org" ||
      parsed.hostname === "exhentai.org") &&
    !isEhentaiViewerUrl(parsed)
  )
    return null;
  return parsed;
}

/** MangaDex is the one Metadata Provider served by the media proxy. */
export function isDoujinMedia(target: string): boolean {
  const parsed = validTarget(target);
  return parsed !== null && parsed.hostname !== "uploads.mangadex.org";
}

/** The URL to fetch for a target: a stale Hitomi URL under warm gg.js routing. */
function routedSource(parsed: URL): URL {
  const routed = routeHitomiImageUrl(parsed.href);
  if (!routed || routed === parsed.href) return parsed;
  const rewritten = new URL(routed);
  return isAllowedHost(rewritten.hostname) ? rewritten : parsed;
}

/**
 * Resolve one proxy target through the memory → disk → upstream layers.
 * Concurrent requests share one load. An E-Hentai page can always be cancelled:
 * it waits its turn on the shared request gate, so once nobody waits for it
 * any more it must not hold up the page being looked at. Any other image is
 * fetched to the end and cached, unless its caller asks for `cancelFetch`.
 */
async function loadMedia(
  target: string,
  parsed: URL,
  requestSignal?: AbortSignal,
  { cancelFetch = false, keep = true }: FetchCoverOptions = {}
): Promise<MediaResult> {
  const key = mediaCacheKey(target, parsed);
  const cached = getCached(key);
  if (cached) return { ok: true, ...cached };

  const signal =
    cancelFetch || isEhentaiViewerUrl(parsed) ? requestSignal : undefined;
  if (signal?.aborted) return unavailable("Request cancelled");
  let entry = inflight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const started: InflightMedia = {
      controller,
      waiters: 0,
      promise: loadMediaUncached(
        key,
        target,
        parsed,
        controller.signal,
        keep
      ).finally(() => {
        if (inflight.get(key) === started) inflight.delete(key);
      }),
    };
    entry = started;
    inflight.set(key, entry);
  }
  const shared = entry;
  shared.waiters++;
  try {
    return await awaitWithSignal(shared.promise, signal);
  } catch (error) {
    if (signal?.aborted) return unavailable("Request cancelled");
    throw error;
  } finally {
    if (--shared.waiters === 0 && signal?.aborted) {
      // A later request starts afresh instead of joining the cancelled load.
      if (inflight.get(key) === shared) inflight.delete(key);
      shared.controller.abort();
    }
  }
}

async function loadMediaUncached(
  key: string,
  target: string,
  parsed: URL,
  signal: AbortSignal,
  keep: boolean
): Promise<MediaResult> {
  const file = diskFile(key);
  const onDisk = await getFromDisk(file);
  if (onDisk) {
    if (keep) setCached(key, file, onDisk); // promote to L1
    return { ok: true, ...onDisk };
  }

  // E-Hentai viewer refs never go through the generic fetch: they are
  // resolved server-side (session + gate + pinned IP) and the image bytes
  // come only from the URL the viewer page itself exposed, so a quota or
  // denial page can never be published as an image.
  if (isEhentaiViewerUrl(parsed)) {
    let out: { buf: Buffer; type: string };
    try {
      out = await ehentaiPreviewBytes(target, signal);
    } catch (error) {
      return unavailable(
        error instanceof Error ? error.message : "E-Hentai preview unavailable"
      );
    }
    if (out.buf.length > MAX_DOWNLOAD_BYTES) return TOO_LARGE;
    return storeMedia(key, file, out.type, out.buf, keep);
  }

  // Hitomi cover URLs embed a routing prefix from gg.js that rotates every
  // few minutes, while Recommendation sets and other stored covers are kept
  // for a day: rebuild a stale URL against warm routing before fetching, and
  // again on demand if the CDN still refuses it.
  const source = routedSource(parsed);
  let res: Response;
  try {
    res = await fetchWithValidatedRedirects(source, signal);
    if (!res.ok && source.hostname.endsWith(`.${HITOMI_CDN}`)) {
      let refreshed: string | null = null;
      try {
        refreshed = await refreshHitomiImageUrl(source.href);
      } catch (error) {
        discardBody(res);
        throw error;
      }
      if (refreshed && refreshed !== source.href) {
        let next: URL;
        try {
          next = new URL(refreshed);
        } catch (error) {
          discardBody(res);
          throw error;
        }
        if (isAllowedHost(next.hostname)) {
          discardBody(res);
          res = await fetchWithValidatedRedirects(next, signal);
        }
      }
    }
  } catch {
    return unavailable("Upstream fetch failed");
  }

  if (!res.ok) {
    discardBody(res);
    return {
      ok: false,
      reason: failureOf(res.status),
      error: `Upstream returned HTTP ${res.status}`,
    };
  }

  let buf: Buffer;
  try {
    buf = await readBodyWithCap(res, MAX_DOWNLOAD_BYTES);
  } catch (error) {
    return error instanceof SizeCapError
      ? TOO_LARGE
      : unavailable("Upstream fetch failed");
  }

  // E-Hentai serves quota/denial HTML with image content types under load:
  // trust only its bytes, never the header. Other CDNs keep a declared raster
  // type; non-image types are sniffed or rejected (see safeMediaType).
  const type = isEhentaiCoverHost(parsed.hostname)
    ? sniffImageType(buf)
    : safeMediaType(res.headers.get("content-type"), buf);
  if (!type) return unavailable("Upstream did not return an image");
  return storeMedia(key, file, type, buf, keep);
}

async function storeMedia(
  key: string,
  file: string,
  type: string,
  buf: Buffer,
  keep: boolean
): Promise<MediaResult> {
  const media = await withDigest(type, buf);
  if (keep) {
    setCached(key, file, media);
    inBackground(setDisk(file, media));
  }
  return { ok: true, ...media };
}

/** Outcome of `fetchCover`: the cover's bytes, or why it can't be fetched. */
export type CoverFetchResult =
  | { ok: true; type: string; bytes: Buffer; etag: string }
  | {
      ok: false;
      /** `not-allowed`: the URL is never fetched (bad URL, host or path). */
      reason: "not-allowed" | MediaFailure;
      error: string;
    };

/**
 * Fetch a cover URL under the cover proxy's rules: allowed hosts, per-host
 * Referer, validated redirects, the size cap, the upstream timeout and image
 * sniffing. Served through the same memory and disk caches as `/media`. A
 * success always carries a safe raster content type. Aborting `signal` drops
 * an E-Hentai page still waiting its turn, and any other fetch only with
 * `cancelFetch` (see `loadMedia`).
 */
export async function fetchCover(
  url: string,
  signal?: AbortSignal,
  options?: FetchCoverOptions
): Promise<CoverFetchResult> {
  const parsed = validTarget(url);
  if (!parsed)
    return { ok: false, reason: "not-allowed", error: "Invalid media URL" };
  const result = await loadMedia(url, parsed, signal, options);
  if (!result.ok) return result;
  // Re-checked on every result: disk-cache entries written by older builds
  // may carry an unvalidated upstream type.
  const type = safeMediaType(result.type, result.buf);
  if (!type)
    return {
      ok: false,
      reason: "unavailable",
      error: "Upstream did not return an image",
    };
  const etag = `W/"${result.buf.length.toString(36)}-${result.digest.toString("base64url").slice(0, 22)}"`;
  return { ok: true, type, bytes: result.buf, etag };
}

/**
 * Warm the cover cache for absolute CDN URLs (e.g. the daily recommendation
 * covers) so the first page view is served from disk instead of the CDN.
 * Best-effort: disallowed URLs are skipped. Returns how many failed to load.
 * Aborting `signal` starts no further cover; those count as failed.
 */
export async function prefetchMedia(
  urls: Iterable<string>,
  signal?: AbortSignal,
  concurrency = 4
): Promise<{ loaded: number; failed: number }> {
  const targets = [...new Set(urls)]
    .map((url) => ({ url, parsed: validTarget(url) }))
    .filter((t): t is { url: string; parsed: URL } => t.parsed !== null);
  const results = await mapLimit(targets, concurrency, async (target) => {
    if (signal?.aborted) return false;
    return loadMedia(target.url, target.parsed).then(
      (r) => r.ok,
      () => false
    );
  });
  const loaded = results.filter(Boolean).length;
  return { loaded, failed: results.length - loaded };
}
