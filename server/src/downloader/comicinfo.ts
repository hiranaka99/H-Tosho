import type { DoujinGallery } from "./types.js";
import { isXmlCharCode, xmlSafeText } from "../lib/xmlChar.js";

/**
 * ComicInfo.xml generation (the CBz standard used by Kavita, Calibre-Web, etc).
 * Text values are wrapped in CDATA so titles/tags with special characters or
 * angle brackets survive a round-trip.
 */

function cdata(value: string | null | undefined): string {
  // CDATA cannot contain the closing sequence `]]>`, nor a character XML does
  // not allow; leaving one of those out comes first, as it can join a `]]>`.
  const safe = xmlSafeText(value ?? "").replace(/\]\]>/g, "]] >");
  return `<![CDATA[${safe}]]>`;
}

/** Names as ComicInfo lists them: trimmed, each once whatever its case, comma-separated. */
export function joinNames(values?: (string | null | undefined)[]): string {
  if (!values?.length) return "";
  // de-duplicate while preserving order
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const t = (v ?? "").trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out.join(", ");
}

function pickLanguage(g: DoujinGallery): string {
  // Real field, populated by every provider at gallery-resolve time.
  return g.language?.trim() ?? "";
}

function pickYear(g: DoujinGallery): string {
  // Real upload/publish date — no more grepping year-like numbers out of tags.
  if (!g.uploadedAt) return "";
  const year = new Date(g.uploadedAt).getUTCFullYear();
  return Number.isFinite(year) && year > 1900 ? String(year) : "";
}

/** Map a doujinshi gallery to the subset of ComicInfo fields we populate. */
export interface ComicInfoFields {
  Title: string;
  Series: string;
  Artist: string;
  Writer: string;
  Characters: string;
  Publisher: string;
  Genre: string;
  SeriesGroup: string;
  Summary: string;
  Tags: string;
  Language: string;
  Year: string;
  Web: string;
  AgeRating: string;
}

export function buildComicInfoFields(g: DoujinGallery): ComicInfoFields {
  const artists = joinNames(g.artists);
  // Series is the primary series name, or falls back to the gallery title.
  const series = (g.series ?? "").trim() || g.title.trim();
  // Doujinshi "genres" are the gendered content tags (female:/male: areas);
  // generic tags stay in Tags. An explicit genres list wins when present.
  const genreNames = g.tags.filter(
    (_t, i) =>
      g.tagNamespaces?.[i] === "female" || g.tagNamespaces?.[i] === "male"
  );
  return {
    Title: g.title.trim(),
    Series: series,
    Artist: artists,
    Writer: artists, // doujinshi typically credit the same circle for writing
    Characters: joinNames(g.characters),
    Publisher: joinNames(g.groups), // circles map to the ComicInfo Publisher role
    Genre: joinNames(g.genres ?? genreNames),
    SeriesGroup: joinNames(g.parodies),
    Summary: joinNames(g.tags).slice(0, 2000),
    Tags: joinNames(g.tags),
    Language: pickLanguage(g),
    Year: pickYear(g),
    Web: g.url ?? "",
    AgeRating: g.isAdult === false ? "" : "Adults Only 18+",
  };
}

/** Render a full ComicInfo.xml document from a gallery. */
export function generateComicInfoXml(
  g: DoujinGallery,
  opts?: { seriesName?: string; number?: string }
): string {
  const f = buildComicInfoFields(g);
  const series = (opts?.seriesName ?? "").trim() || f.Series;
  const number = (opts?.number ?? "").trim();
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    `  <Title>${cdata(f.Title)}</Title>`,
    series && `  <Series>${cdata(series)}</Series>`,
    number && `  <Number>${number}</Number>`,
    f.Artist && `  <Artist>${cdata(f.Artist)}</Artist>`,
    f.Writer && `  <Writer>${cdata(f.Writer)}</Writer>`,
    f.Characters && `  <Characters>${cdata(f.Characters)}</Characters>`,
    f.Publisher && `  <Publisher>${cdata(f.Publisher)}</Publisher>`,
    f.Genre && `  <Genre>${cdata(f.Genre)}</Genre>`,
    f.Summary && `  <Summary>${cdata(f.Summary)}</Summary>`,
    f.Tags && `  <Tags>${cdata(f.Tags)}</Tags>`,
    f.Language && `  <Language>${cdata(f.Language)}</Language>`,
    f.Year && `  <Year>${f.Year}</Year>`,
    f.SeriesGroup && `  <SeriesGroup>${cdata(f.SeriesGroup)}</SeriesGroup>`,
    f.Web && `  <Web>${cdata(f.Web)}</Web>`,
    f.AgeRating && `  <AgeRating>${f.AgeRating}</AgeRating>`,
    "</ComicInfo>",
  ];
  return lines.filter((l) => l.length > 0).join("\n") + "\n";
}

/** Fields offered in the editor form, in display order. */
export const COMICINFO_EDITOR_FIELDS = [
  "Title",
  "Series",
  "Number",
  "Volume",
  "Artist",
  "Writer",
  "Publisher",
  "Summary",
  "Tags",
  "Language",
  "Year",
  "Web",
] as const;

/** Parsed ComicInfo document: decoded values plus raw inner content for round-tripping. */
export interface ComicInfoDoc {
  /** Tag names in document order (first occurrence). */
  order: string[];
  /** Decoded text value per tag (CDATA unwrapped, nested markup stripped). */
  fields: Record<string, string>;
  /** Raw inner XML per tag — preserves CDATA and nested structures verbatim. */
  rawInner: Record<string, string>;
}

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * Decode the references XML defines: the five named entities and numeric
 * references to characters XML allows. Anything else stays as written, because
 * this reader also serves archives tagged by other tools and must not throw.
 */
function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[\da-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (match, entity: string) => {
      if (entity[0] !== "#") return XML_ENTITIES[entity];
      const hex = entity[1] === "x";
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return isXmlCharCode(code) ? String.fromCodePoint(code) : match;
    }
  );
}

/**
 * Decode a tag's inner content to display text: CDATA sections are literal,
 * text outside them has its entities decoded, and nested markup is dropped.
 */
function decodeValue(inner: string): string {
  const source = inner.trim();
  let value = "";
  let literal = true;
  let position = 0;
  while (position < source.length) {
    const open = source.indexOf("<", position);
    const text = source.slice(position, open < 0 ? source.length : open);
    if (text) {
      value += decodeEntities(text);
      literal = false;
    }
    if (open < 0) break;
    if (source.startsWith("<![CDATA[", open)) {
      const close = source.indexOf("]]>", open + 9);
      value += source.slice(open + 9, close < 0 ? source.length : close);
      position = close < 0 ? source.length : close + 3;
    } else {
      const close = source.indexOf(">", open);
      literal = false;
      position = close < 0 ? source.length : close + 1;
    }
  }
  // A value made only of CDATA is returned exactly as written.
  return literal ? value : value.trim();
}

/**
 * Parse a ComicInfo.xml document into an ordered tag map. Handles the flat
 * scalar layout the format is known for and tolerates nested content (e.g.
 * <Pages>) by keeping its raw inner XML so it survives a round-trip.
 */
export function parseComicInfo(xml: string): ComicInfoDoc {
  const doc: ComicInfoDoc = { order: [], fields: {}, rawInner: {} };
  const open = /<ComicInfo\b[^>]*>/i.exec(xml);
  if (!open) return doc;
  const close = /<\/ComicInfo\s*>/i.exec(xml);
  const body = xml.slice(
    open.index + open[0].length,
    close ? close.index : xml.length
  );

  // Comments and CDATA between elements are skipped whole, so markup inside
  // them (a commented-out <Series>) is never read as an element.
  const tagRe =
    /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<([A-Za-z][\w.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(body))) {
    const name = m[1];
    if (!name) continue;
    const selfClose = m[3] === "/";
    const contentStart = m.index + m[0].length;
    let inner: string;
    if (selfClose) {
      inner = "";
    } else {
      const closeTag = `</${name}>`;
      const closeIdx = body.indexOf(closeTag, contentStart);
      const end = closeIdx >= 0 ? closeIdx : body.length;
      inner = body.slice(contentStart, end);
      // Skip past the closing tag so nested tags are not re-scanned as top level.
      if (closeIdx >= 0) tagRe.lastIndex = closeIdx + closeTag.length;
    }
    if (!doc.order.includes(name)) doc.order.push(name);
    doc.rawInner[name] = inner;
    doc.fields[name] = decodeValue(inner);
  }
  return doc;
}

/**
 * Render a ComicInfo.xml document. Edited tags are emitted from `values`
 * (CDATA-wrapped); untouched tags keep their original raw inner content when
 * provided, so nested/unknown structures round-trip intact. Empty values are
 * omitted, matching the download generator's behavior.
 */
export function renderComicInfoXml(opts: {
  values: Record<string, string>;
  order?: string[];
  rawInner?: Record<string, string>;
  edited?: string[];
}): string {
  const { values, order = [], rawInner = {}, edited = [] } = opts;
  const tags = [...order];
  for (const k of Object.keys(values)) if (!tags.includes(k)) tags.push(k);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  ];
  for (const t of tags) {
    if (edited.includes(t)) {
      const v = (values[t] ?? "").trim();
      if (!v) continue;
      lines.push(`  <${t}>${cdata(v)}</${t}>`);
    } else if (rawInner[t] !== undefined) {
      lines.push(`  <${t}>${rawInner[t]}</${t}>`);
    } else {
      const v = (values[t] ?? "").trim();
      if (!v) continue;
      lines.push(`  <${t}>${cdata(v)}</${t}>`);
    }
  }
  lines.push("</ComicInfo>");
  return lines.join("\n") + "\n";
}
