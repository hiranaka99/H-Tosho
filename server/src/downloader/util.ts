import path from "node:path";

/**
 * Shared helpers for the doujinshi downloader: filename sanitization,
 * JSON extraction from JS payloads, HTML decoding/tag stripping, and URL
 * helpers used by the scraper modules and the queue writer.
 */

/**
 * Longest name one path component may have. ext4, btrfs, XFS and APFS count
 * UTF-8 bytes, so a CJK character costs 3 of them.
 */
const FILENAME_MAX_BYTES = 255;
/** Length cap of the original rule, kept so names that already fit stay the same. */
const LEGACY_MAX_LENGTH = 220;
/** Cap on the `source-id` inside a gallery name's ` [source-id]` suffix. */
const IDENTITY_MAX_LENGTH = 80;
const CBZ_EXTENSION = ".cbz";

/**
 * Longest prefix of `s` that is at most `maxLength` UTF-16 units and
 * `maxBytes` UTF-8 bytes, never splitting a code point.
 */
function truncateName(s: string, maxLength: number, maxBytes: number): string {
  let length = 0;
  let size = 0;
  for (const char of s) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (length + char.length > maxLength || size + charBytes > maxBytes) break;
    length += char.length;
    size += charBytes;
  }
  return s.slice(0, length);
}

/** Path separators and illegal characters removed, with no length limit. */
function stripIllegalFilenameChars(name: string, fallback: string): string {
  let out = String(name ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .trim();
  if (!out) out = fallback;
  // Avoid filesystem path traversal via ".." or leading dots.
  out = out.replace(/\.\.+/g, ".");
  if (out.startsWith(".")) out = out.replace(/^\.+/, "");
  if (!out) out = fallback;
  return out;
}

/**
 * Strip path separators + illegal filename characters and trim, then cut the
 * name to fit one path component.
 */
export function sanitizeFilename(name: string, fallback = "Gallery"): string {
  return truncateName(
    stripIllegalFilenameChars(name, fallback),
    LEGACY_MAX_LENGTH,
    FILENAME_MAX_BYTES
  ).trim();
}

/** `sanitizeFilename` under the original rule: 220 UTF-16 units, no byte count. */
function legacySanitizeFilename(name: string, fallback: string): string {
  return stripIllegalFilenameChars(name, fallback)
    .slice(0, LEGACY_MAX_LENGTH)
    .trim();
}

/**
 * `galleryFilesystemName` under the original rule, kept verbatim, including
 * its cuts that can split a surrogate pair, so lookups find what it wrote.
 */
function legacyGalleryFilesystemName(
  title: string,
  source: string,
  galleryId: string
): string {
  const base = legacySanitizeFilename(
    title || `Gallery ${galleryId}`,
    `Gallery-${galleryId}`
  );
  const identity = legacySanitizeFilename(
    `${source}-${galleryId}`,
    "gallery"
  ).slice(0, IDENTITY_MAX_LENGTH);
  const suffix = ` [${identity}]`;
  const maxBaseLength = Math.max(1, LEGACY_MAX_LENGTH - suffix.length);
  return `${base.slice(0, maxBaseLength).trim()}${suffix}`;
}

/** A gallery name of at most `maxBytes`, ending in its ` [source-id]` suffix. */
function fitGalleryName(
  title: string,
  source: string,
  galleryId: string,
  maxBytes: number
): string {
  const base = stripIllegalFilenameChars(
    title || `Gallery ${galleryId}`,
    `Gallery-${galleryId}`
  );
  const identity = truncateName(
    stripIllegalFilenameChars(`${source}-${galleryId}`, "gallery"),
    IDENTITY_MAX_LENGTH,
    IDENTITY_MAX_LENGTH
  );
  const suffix = ` [${identity}]`;
  const fitted = truncateName(
    base,
    Math.max(1, LEGACY_MAX_LENGTH - suffix.length),
    maxBytes - Buffer.byteLength(suffix, "utf8")
  ).trim();
  return `${fitted}${suffix}`;
}

/**
 * Stable, readable filesystem name that cannot collide across galleries. It
 * names the gallery's folder and, with `.cbz` added, fits as its archive name.
 */
export function galleryFilesystemName(
  title: string,
  source: string,
  galleryId: string
): string {
  return fitGalleryName(
    title,
    source,
    galleryId,
    FILENAME_MAX_BYTES - CBZ_EXTENSION.length
  );
}

/**
 * Folder names a gallery's download may have on disk, current rule first. The
 * older names come from the 220-character rule, which counted no bytes, and
 * from title-only folders written before the ` [source-id]` suffix existed.
 */
export function galleryFolderCandidates(
  title: string,
  source: string,
  galleryId: string
): string[] {
  return [
    ...new Set([
      galleryFilesystemName(title, source, galleryId),
      legacyGalleryFilesystemName(title, source, galleryId),
      legacySanitizeFilename(title, `Gallery-${galleryId}`),
    ]),
  ];
}

/**
 * The gallery's `.cbz` file name. A chapter number adds a `chNN ` prefix, and
 * the title gives up the bytes it takes.
 */
export function galleryArchiveName(
  title: string,
  source: string,
  galleryId: string,
  chapterNumber: number | null
): string {
  const prefix =
    chapterNumber != null ? `ch${String(chapterNumber).padStart(2, "0")} ` : "";
  const name = fitGalleryName(
    title,
    source,
    galleryId,
    FILENAME_MAX_BYTES -
      CBZ_EXTENSION.length -
      Buffer.byteLength(prefix, "utf8")
  );
  return `${prefix}${name}${CBZ_EXTENSION}`;
}

/**
 * Pull the first balanced JSON object out of a blob of text (e.g. a JS file
 * containing `var galleryinfo = { ... };`).
 */
export function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** Decode the most common HTML entities present in scraped titles/tags. */
export function decodeHtmlEntities(s: string): string {
  return String(s ?? "").replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g,
    (match, entity: string) => {
      if (entity[0] === "#") {
        const hex = entity[1] === "x" || entity[1] === "X";
        const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
        case "#39":
          return "'";
        case "nbsp":
          return " ";
        default:
          return match;
      }
    }
  );
}

/** Remove HTML tags from a fragment. */
export function stripTags(s: string): string {
  return decodeHtmlEntities(String(s ?? "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** First capture group of a regex match, or null. */
export function cap(text: string, re: RegExp, group = 1): string | null {
  const m = re.exec(text);
  return m ? (m[group] ?? null) : null;
}

/** File extension (lowercase, no dot) from a URL or filename. */
export function extFromUrl(url: string, fallback = "jpg"): string {
  const clean = url.split("?")[0].split("#")[0];
  const ext = path.extname(clean).replace(/^\./, "").toLowerCase();
  if (!ext || ext.length > 5) return fallback;
  return ext;
}

/** Zero-pad a page number for stable ordering inside archives. */
export function padPage(index: number, total: number): string {
  const width = total >= 1000 ? 4 : total >= 100 ? 3 : 2;
  return String(index).padStart(width, "0");
}

/**
 * Normalize a provider-supplied upload/publish date into an ISO 8601 string
 * (UTC), or undefined when the value is missing/unparseable. Handles the two
 * shapes the doujin sources use:
 *   - nHentai v2 `upload_date`: unix **seconds** (e.g. 1403964737).
 *   - Hitomi `date`: a string like `"2026-08-22 12:53:00-05"` (space separator
 *     and a short `±HH` offset, which is not valid ISO on its own).
 */
export function toIsoDate(raw: unknown): string | undefined {
  if (raw == null || raw === "") return undefined;
  let d: Date;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Treat small numbers as unix seconds, large ones as milliseconds.
    const ms = raw < 1e12 ? raw * 1000 : raw;
    d = new Date(ms);
  } else if (raw instanceof Date) {
    d = raw;
  } else if (typeof raw === "string") {
    let norm = raw.trim().replace(" ", "T");
    // Only expand an offset on a time; a date-only YYYY-MM-DD ends in -DD.
    norm = norm.replace(/(\d{2}:\d{2}(?::\d{2})?)([+-]\d{2})$/, "$1$2:00");
    d = new Date(norm);
  } else {
    return undefined;
  }
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}
