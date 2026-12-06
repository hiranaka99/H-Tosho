import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "../db/index.js";
import { mapLimit } from "../lib/http.js";
import { refreshHitomiImageUrl, routeHitomiImageUrl } from "./hitomi.js";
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

/**
 * In-memory LRU cache of proxied image bytes so repeated renders don't re-fetch
 * the CDN. `touchedAt` is when the entry's disk copy last had its access recorded.
 */
const cache = new Map<
  string,
  { at: number; touchedAt: number; type: string; buf: Buffer }
>();
let cacheBytes = 0;
const inflight = new Map<string, Promise<MediaResult>>();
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
/** Bytes on disk as of the last sweep plus writes since; null until the first sweep. */
let diskBytes: number | null = null;
/** Bytes written while a sweep runs (its directory listing may miss them). */
let diskBytesDuringSweep = 0;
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
const ALLOWED_HOSTS = ["uploads.mangadex.org", "gold-usergeneratedcontent.net"];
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

function getCached(key: string): { type: string; buf: Buffer } | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    cacheBytes -= hit.buf.length;
    return null;
  }
  // Promote to MRU.
  cache.delete(key);
  cache.set(key, hit);
  // A memory hit is an access too: record it on the disk copy, or eviction
  // would treat a cover shown only from memory as unused.
  if (Date.now() - hit.touchedAt > DISK_TOUCH_INTERVAL_MS) {
    hit.touchedAt = Date.now();
    inBackground(touchDisk(key));
  }
  return { type: hit.type, buf: hit.buf };
}

function setCached(key: string, type: string, buf: Buffer): void {
  if (buf.length > CACHE_MAX_BYTES) return;
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cacheBytes -= existing.buf.length;
  }
  while (
    cache.size >= CACHE_MAX ||
    (cacheBytes + buf.length > CACHE_TOTAL_MAX_BYTES && cache.size > 0)
  ) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) cacheBytes -= oldest.buf.length;
  }
  // Only called right after a disk read or write, which recorded the access.
  cache.set(key, { at: Date.now(), touchedAt: Date.now(), type, buf });
  cacheBytes += buf.length;
}

/** Hitomi image CDN hosts (`a1.`, `w2.`, `3.`, …) — not thumbnail hosts like `tn.`. */
const HITOMI_IMAGE_HOST = /^[aw]?\d*\.gold-usergeneratedcontent\.net$/i;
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
/** Header prefix for single-file packed L2 cache entries: 5-byte magic + 2-byte BE MIME length. */
const MEDIA_MAGIC = Buffer.from("HTMC\x01");

/** L2 lookup: read a cached cover from disk (missing/expired → null). */
async function getFromDisk(
  key: string
): Promise<{ type: string; buf: Buffer } | null> {
  const file = diskFile(key);
  try {
    const st = await fs.stat(file);
    if (Date.now() - st.mtimeMs > DISK_TTL_MS) {
      await fs.rm(file, { force: true });
      await fs.rm(file + ".type", { force: true });
      return null;
    }
    const raw = await fs.readFile(file);
    if (raw.length >= 7 && raw.subarray(0, 5).equals(MEDIA_MAGIC)) {
      const typeLen = raw.readUInt16BE(5);
      if (7 + typeLen > raw.length) return null;
      // Record the access (atime only: mtime stays the write time that drives
      // the TTL) so eviction drops the least recently used entries, not merely
      // the oldest written. Fire-and-forget; explicit utimes works even on
      // noatime mounts.
      if (Date.now() - st.atimeMs > DISK_TOUCH_INTERVAL_MS) {
        inBackground(fs.utimes(file, new Date(), st.mtime));
      }
      return {
        type: raw.toString("utf8", 7, 7 + typeLen) || "image/jpeg",
        buf: raw.subarray(7 + typeLen),
      };
    }
    const typeRaw = await fs.readFile(file + ".type", "utf8").catch(() => "");
    const type = typeRaw.trim() || "image/jpeg";
    // The rewrite records this access too.
    inBackground(migrateLegacyEntry(file, type, raw, st.mtime));
    return { type, buf: raw };
  } catch {
    return null;
  }
}

/** Record an access on a disk entry, keeping its write time (mtime) for the TTL. */
async function touchDisk(key: string): Promise<void> {
  const file = diskFile(key);
  const st = await fs.stat(file);
  await fs.utimes(file, new Date(), st.mtime);
}

/**
 * The disk layer's total byte budget. `HTOSHO_COVER_CACHE_MAX_BYTES` overrides
 * the 256 MB default (tests use it to exercise eviction with small covers).
 */
function diskMaxBytes(): number {
  const v = Number(process.env.HTOSHO_COVER_CACHE_MAX_BYTES);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_DISK_MAX_BYTES;
}

/**
 * Sweep the disk layer: drop expired entries, then remove the least recently
 * accessed ones until the total is within the byte budget.
 */
async function evictDiskCache(): Promise<void> {
  if (diskEvictRunning) return diskEvictRunning;
  diskBytesDuringSweep = 0;
  diskEvictRunning = (async () => {
    let remaining: number | null = null;
    try {
      const entries = await fs.readdir(MEDIA_CACHE_DIR);
      const dataFiles = entries.filter(
        (e) => !e.endsWith(".type") && !e.endsWith(".tmp")
      );
      // Legacy `.type` sidecars (from older builds), keyed by their entry.
      const sidecars = new Set(
        entries.filter((e) => e.endsWith(".type")).map((e) => e.slice(0, -5))
      );
      const stamped = (
        await mapLimit(dataFiles, 16, async (name) => {
          try {
            const st = await fs.stat(path.join(MEDIA_CACHE_DIR, name));
            return {
              name,
              size: st.size,
              writtenAt: st.mtimeMs,
              // Last access (bumped on L2 hits) or write, whichever is newer.
              usedAt: Math.max(st.atimeMs, st.mtimeMs),
            };
          } catch {
            return null;
          }
        })
      ).filter((entry) => entry !== null);
      const now = Date.now();
      const doomed = stamped.filter((e) => now - e.writtenAt > DISK_TTL_MS);
      const kept = stamped
        .filter((e) => now - e.writtenAt <= DISK_TTL_MS)
        .toSorted((a, b) => a.usedAt - b.usedAt);
      let total = kept.reduce((sum, e) => sum + e.size, 0);
      const budget = diskMaxBytes();
      let evicted = 0;
      while (total > budget && evicted < kept.length) {
        total -= kept[evicted].size;
        doomed.push(kept[evicted]);
        evicted += 1;
      }
      await mapLimit(doomed, 16, async (old) => {
        await fs.rm(path.join(MEDIA_CACHE_DIR, old.name), { force: true });
      });
      // Sidecars go with their evicted entry, and orphans (no entry) always.
      const stampedNames = new Set(stamped.map((e) => e.name));
      const doomedSidecars = [
        ...doomed.map((e) => e.name).filter((name) => sidecars.has(name)),
        ...[...sidecars].filter((name) => !stampedNames.has(name)),
      ];
      await mapLimit(doomedSidecars, 16, async (name) => {
        await fs.rm(path.join(MEDIA_CACHE_DIR, name + ".type"), {
          force: true,
        });
      });
      remaining = total;
    } catch {
      /* disk cache eviction is best-effort */
    } finally {
      lastDiskEvictAt = Date.now();
      // Writes that landed mid-sweep may be missing from its listing; counting
      // them again only brings the next sweep forward.
      diskBytes = remaining === null ? null : remaining + diskBytesDuringSweep;
      diskEvictRunning = null;
    }
  })();
  return diskEvictRunning;
}

/**
 * Atomically write one packed entry (header, content type, bytes), recording
 * an access now and `writtenAt` as the write time the TTL counts from.
 * Returns the bytes written.
 */
async function writePacked(
  file: string,
  type: string,
  buf: Buffer,
  writtenAt: Date
): Promise<number> {
  const suffix = `.${randomUUID()}.tmp`;
  const typeBuf = Buffer.from(type, "utf8");
  const header = Buffer.allocUnsafe(7);
  MEDIA_MAGIC.copy(header, 0);
  header.writeUInt16BE(typeBuf.length, 5);
  const packed = Buffer.concat([header, typeBuf, buf]);
  try {
    await fs.writeFile(file + suffix, packed);
    await fs.utimes(file + suffix, new Date(), writtenAt);
    await fs.rename(file + suffix, file);
  } catch (error) {
    await fs.rm(file + suffix, { force: true });
    throw error;
  }
  return packed.length;
}

/**
 * Fold a legacy entry (raw bytes plus a `.type` sidecar, from older builds)
 * into the packed format and drop its sidecar. The write time is kept, so the
 * entry expires when it would have.
 */
async function migrateLegacyEntry(
  file: string,
  type: string,
  buf: Buffer,
  writtenAt: Date
): Promise<void> {
  await writePacked(file, type, buf, writtenAt);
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
    inBackground(evictDiskCache());
  }, delayMs);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
    startupSweepPending = false;
  };
}

/** L2 store (best-effort): write bytes + content-type atomically, sweep once over budget. */
async function setDisk(key: string, type: string, buf: Buffer): Promise<void> {
  if (buf.length > CACHE_MAX_BYTES) return;
  try {
    if (!mediaCacheDirReady) {
      await fs.mkdir(MEDIA_CACHE_DIR, { recursive: true });
      mediaCacheDirReady = true;
    }
    // Stamp write and access with the clock the TTL and eviction compare
    // against, so every entry is aged on one clock. A legacy `.type` sidecar
    // left for this key is not removed here: eviction removes it with the entry.
    const now = new Date();
    const written = await writePacked(diskFile(key), type, buf, now);
    if (diskBytes !== null) diskBytes += written;
    if (diskEvictRunning) diskBytesDuringSweep += written;
    else if (
      !startupSweepPending &&
      (diskBytes === null ||
        diskBytes > diskMaxBytes() ||
        Date.now() - lastDiskEvictAt >= DISK_SWEEP_INTERVAL_MS)
    ) {
      inBackground(evictDiskCache());
    }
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
async function fetchWithValidatedRedirects(start: URL): Promise<Response> {
  let current = start;
  for (let hop = 0; ; hop++) {
    const res = await fetch(current, {
      headers: hopHeaders(current.hostname),
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      discardBody(res);
      const loc = res.headers.get("location");
      if (!loc || hop >= MAX_REDIRECTS) throw new Error("Too many redirects");
      const next = new URL(loc, current);
      if (!isHttpUrl(next) || !isAllowedHost(next.hostname))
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

/** Read a response body into a Buffer, throwing once the byte cap is exceeded. */
async function readBodyWithCap(
  res: Response,
  maxBytes: number
): Promise<Buffer> {
  // Test doubles and some fetch polyfills hand back a body without a reader.
  const body = res.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value: unknown = chunk.value;
      if (value instanceof Uint8Array) {
        received += value.byteLength;
        if (received > maxBytes) {
          void reader.cancel?.().catch(() => undefined);
          throw new Error("Response exceeds size cap");
        }
        // Zero-copy view; the single concat below is the only copy.
        chunks.push(
          Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        );
      }
    }
    // Always concat (even a single chunk) so a cached entry never pins a
    // larger pooled upstream ArrayBuffer.
    return Buffer.concat(chunks, received);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("Response exceeds size cap");
  return buf;
}

type MediaResult =
  { ok: true; type: string; buf: Buffer } | { ok: false; error: string };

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

/** The URL to fetch for a target: a stale Hitomi URL under warm gg.js routing. */
function routedSource(parsed: URL): URL {
  const routed = routeHitomiImageUrl(parsed.href);
  if (!routed || routed === parsed.href) return parsed;
  const rewritten = new URL(routed);
  return isAllowedHost(rewritten.hostname) ? rewritten : parsed;
}

/** Resolve one proxy target through the memory → disk → upstream layers. */
async function loadMedia(target: string, parsed: URL): Promise<MediaResult> {
  const key = mediaCacheKey(target, parsed);
  const cached = getCached(key);
  if (cached) return { ok: true, ...cached };

  const existing = inflight.get(key);
  if (existing) return existing;

  const promise = loadMediaUncached(key, target, parsed).finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}

async function loadMediaUncached(
  key: string,
  target: string,
  parsed: URL
): Promise<MediaResult> {
  const onDisk = await getFromDisk(key);
  if (onDisk) {
    setCached(key, onDisk.type, onDisk.buf); // promote to L1
    return { ok: true, ...onDisk };
  }

  // E-Hentai viewer refs never go through the generic fetch: they are
  // resolved server-side (session + gate + pinned IP) and the image bytes
  // come only from the URL the viewer page itself exposed, so a quota or
  // denial page can never be published as an image.
  if (isEhentaiViewerUrl(parsed)) {
    let out: { buf: Buffer; type: string };
    try {
      out = await ehentaiPreviewBytes(target);
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "E-Hentai preview unavailable",
      };
    }
    if (out.buf.length > MAX_DOWNLOAD_BYTES)
      return { ok: false, error: "Response too large" };
    setCached(key, out.type, out.buf);
    inBackground(setDisk(key, out.type, out.buf));
    return { ok: true, ...out };
  }

  // Hitomi cover URLs embed a routing prefix from gg.js that rotates every
  // few minutes, while Recommendation sets and other stored covers are kept
  // for a day: rebuild a stale URL against warm routing before fetching, and
  // again on demand if the CDN still refuses it.
  const source = routedSource(parsed);
  let res: Response;
  try {
    res = await fetchWithValidatedRedirects(source);
    if (!res.ok && source.hostname.endsWith(".gold-usergeneratedcontent.net")) {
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
          res = await fetchWithValidatedRedirects(next);
        }
      }
    }
  } catch {
    return { ok: false, error: "Upstream fetch failed" };
  }

  if (!res.ok) {
    discardBody(res);
    return {
      ok: false,
      error: `Upstream returned HTTP ${res.status}`,
    };
  }

  const declaredLength = Number(res.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_DOWNLOAD_BYTES) {
    discardBody(res);
    return { ok: false, error: "Response too large" };
  }

  let buf: Buffer;
  try {
    buf = await readBodyWithCap(res, MAX_DOWNLOAD_BYTES);
  } catch {
    return { ok: false, error: "Response too large" };
  }

  // E-Hentai serves quota/denial HTML with image content types under load:
  // trust only its bytes, never the header. Other CDNs keep a declared raster
  // type; non-image types are sniffed or rejected (see safeMediaType).
  const type = isEhentaiCoverHost(parsed.hostname)
    ? sniffImageType(buf)
    : safeMediaType(res.headers.get("content-type"), buf);
  if (!type)
    return {
      ok: false,
      error: "Upstream did not return an image",
    };
  setCached(key, type, buf);
  inBackground(setDisk(key, type, buf));
  return { ok: true, type, buf };
}

/** Outcome of `fetchCover`: the cover's bytes, or why it can't be fetched. */
export type CoverFetchResult =
  | { ok: true; type: string; bytes: Buffer }
  | {
      ok: false;
      /** `not-allowed`: the URL is never fetched (bad URL, host or path). */
      reason: "not-allowed" | "unavailable";
      error: string;
    };

/**
 * Fetch a cover URL under the cover proxy's rules: allowed hosts, per-host
 * Referer, validated redirects, the size cap, the upstream timeout and image
 * sniffing. Served through the same memory and disk caches as `/media`. A
 * success always carries a safe raster content type.
 */
export async function fetchCover(url: string): Promise<CoverFetchResult> {
  const parsed = validTarget(url);
  if (!parsed)
    return { ok: false, reason: "not-allowed", error: "Invalid media URL" };
  const result = await loadMedia(url, parsed);
  if (!result.ok)
    return { ok: false, reason: "unavailable", error: result.error };
  // Re-checked on every result: disk-cache entries written by older builds
  // may carry an unvalidated upstream type.
  const type = safeMediaType(result.type, result.buf);
  if (!type)
    return {
      ok: false,
      reason: "unavailable",
      error: "Upstream did not return an image",
    };
  return { ok: true, type, bytes: result.buf };
}

/**
 * Warm the cover cache for absolute CDN URLs (e.g. the daily recommendation
 * covers) so the first page view is served from disk instead of the CDN.
 * Best-effort: disallowed URLs are skipped. Returns how many failed to load.
 */
export async function prefetchMedia(
  urls: Iterable<string>,
  concurrency = 4
): Promise<{ loaded: number; failed: number }> {
  const targets = [...new Set(urls)]
    .map((url) => ({ url, parsed: validTarget(url) }))
    .filter((t): t is { url: string; parsed: URL } => t.parsed !== null);
  const results = await mapLimit(targets, concurrency, ({ url, parsed }) =>
    loadMedia(url, parsed).then(
      (r) => r.ok,
      () => false
    )
  );
  const loaded = results.filter(Boolean).length;
  return { loaded, failed: results.length - loaded };
}
