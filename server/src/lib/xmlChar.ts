/**
 * Whether a code point is a character XML text may hold (the XML 1.0 `Char`
 * production). Scraped titles and tags end up in ComicInfo.xml, so entity
 * decoders only turn a numeric reference into a character that passes this.
 */
export function isXmlCharCode(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}
