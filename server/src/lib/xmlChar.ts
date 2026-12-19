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

/**
 * `text` without the characters XML cannot hold. No escape writes one of
 * them, so a document that has one is unreadable to a strict reader, and text
 * that reaches a ComicInfo.xml as JSON gave it (a title, a tag, a pasted
 * value) can carry any of them.
 */
export function xmlSafeText(text: string): string {
  let kept = "";
  let dropped = false;
  for (const char of text) {
    if (isXmlCharCode(char.codePointAt(0) ?? 0)) kept += char;
    else dropped = true;
  }
  return dropped ? kept : text;
}

/** A series rename has to be representable in both Kavita and ComicInfo.Series. */
export function xmlSafeSeriesTitle(value: string): string {
  const title = xmlSafeText(value).trim();
  if (!title)
    throw new Error("The series title contains no valid XML characters.");
  return title;
}
