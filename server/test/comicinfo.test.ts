import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import {
  buildComicInfoFields,
  generateComicInfoXml,
  parseComicInfo,
  renderComicInfoXml,
} from "../src/downloader/comicinfo.js";
import { isXmlCharCode } from "../src/lib/xmlChar.js";
import type { DoujinGallery } from "../src/downloader/types.js";

function gallery(overrides: Partial<DoujinGallery> = {}): DoujinGallery {
  return {
    source: "hitomi",
    galleryId: "1",
    title: "Some Title",
    tags: ["vanilla", "group", "sole female"],
    tagNamespaces: [null, "male", "female"],
    artists: ["alpha"],
    ...overrides,
  } as DoujinGallery;
}

test("Year comes from the upload date, not tag grep", () => {
  const withDate = buildComicInfoFields(
    gallery({ uploadedAt: "2024-03-05T12:00:00-05:00" })
  );
  assert.equal(withDate.Year, "2024");
  // A 4-digit-looking tag must not leak into Year when no date exists.
  const noDate = buildComicInfoFields(
    gallery({ uploadedAt: undefined, tags: ["2024 pages"] })
  );
  assert.equal(noDate.Year, "");
});

test("Language comes from the language field, not a language: tag prefix", () => {
  const fields = buildComicInfoFields(
    gallery({
      language: "english",
      tags: ["language:japanese", "vanilla"],
      tagNamespaces: [undefined, undefined],
    })
  );
  assert.equal(fields.Language, "english");
  assert.equal(buildComicInfoFields(gallery({})).Language, "");
});

test("Characters, Publisher (circles) and SeriesGroup (parodies) map through", () => {
  const fields = buildComicInfoFields(
    gallery({
      characters: [" CHARACTER a", "character a", "Char B"],
      groups: ["Some Circle"],
      parodies: ["Blue Archive", "Original"],
      series: "Blue Archive",
    })
  );
  assert.equal(fields.Characters, "CHARACTER a, Char B");
  assert.equal(fields.Publisher, "Some Circle");
  assert.equal(fields.SeriesGroup, "Blue Archive, Original");
  assert.equal(fields.Series, "Blue Archive");
});

test("Genre holds the gendered tags", () => {
  assert.equal(buildComicInfoFields(gallery({})).Genre, "group, sole female");
});

test("generateComicInfoXml emits the new roles and they survive a round-trip", () => {
  const xml = generateComicInfoXml(
    gallery({
      characters: ["Char B"],
      groups: ["Some Circle"],
      parodies: ["Blue Archive"],
      language: "english",
      uploadedAt: "2024-03-05T12:00:00Z",
      url: "https://hitomi.la/galleries/1.html",
    }),
    { seriesName: "Kavita Series", number: "3" }
  );
  assert.match(xml, /<Characters><!\[CDATA\[Char B\]\]><\/Characters>/);
  assert.match(xml, /<Publisher><!\[CDATA\[Some Circle\]\]><\/Publisher>/);
  assert.match(xml, /<SeriesGroup><!\[CDATA\[Blue Archive\]\]><\/SeriesGroup>/);
  assert.match(xml, /<Genre><!\[CDATA\[group, sole female\]\]><\/Genre>/);
  assert.match(xml, /<Number>3<\/Number>/);

  const doc = parseComicInfo(xml);
  assert.equal(doc.fields["Characters"], "Char B");
  assert.equal(doc.fields["Publisher"], "Some Circle");
  assert.equal(doc.fields["SeriesGroup"], "Blue Archive");
  assert.ok(doc.order.indexOf("Characters") < doc.order.indexOf("Publisher"));
});

test("parseComicInfo decodes entity-escaped text and keeps CDATA literal", () => {
  const { fields } = parseComicInfo(
    [
      "<ComicInfo>",
      "<Series>Tom &amp; Jerry</Series>",
      "<Title>A &lt;3 B &gt; C</Title>",
      "<Writer>O&apos;Neil &quot;The Pen&quot; &#38; Co &#x65E5;&#26412;</Writer>",
      "<Summary><![CDATA[literal &amp; <b>kept</b>]]></Summary>",
      "<Tags><![CDATA[a]]]]><![CDATA[>b]]></Tags>",
      "<Notes>&nbsp; &#0; &#xD800; &#99999999; AT&T</Notes>",
      "</ComicInfo>",
    ].join("\n")
  );
  assert.equal(fields.Series, "Tom & Jerry");
  assert.equal(fields.Title, "A <3 B > C");
  assert.equal(fields.Writer, `O'Neil "The Pen" & Co 日本`);
  // CDATA is already literal text: nothing inside it is an entity or markup.
  assert.equal(fields.Summary, "literal &amp; <b>kept</b>");
  // "]]>" can only be written by splitting it across two CDATA sections.
  assert.equal(fields.Tags, "a]]>b");
  // Anything XML does not define stays as written rather than throwing.
  assert.equal(fields.Notes, "&nbsp; &#0; &#xD800; &#99999999; AT&T");
});

test("a written document leaves out the characters XML cannot hold", () => {
  // A JSON title can carry any of these: "\u0001" is a legal JSON escape.
  const title = "Bad\u0001 Ti\u000btle\ufffe \ud800x";
  const documents = [
    generateComicInfoXml(gallery({ title, tags: ["a\u0008b", "]]\u0000>"] })),
    renderComicInfoXml({ values: { Title: title }, edited: ["Title"] }),
  ];
  for (const xml of documents) {
    for (const char of xml) assert.ok(isXmlCharCode(char.codePointAt(0) ?? 0));
    assert.equal(parseComicInfo(xml).fields.Title, "Bad Title x");
  }
  // Leaving a character out cannot close the CDATA section early.
  assert.equal(parseComicInfo(documents[0]).fields.Tags, "ab, ]] >");
  // Tabs and line breaks are text XML holds.
  assert.equal(
    parseComicInfo(
      renderComicInfoXml({
        values: { Summary: "a\tb\nc" },
        edited: ["Summary"],
      })
    ).fields.Summary,
    "a\tb\nc"
  );
});

describe("a ComicInfo.xml with a commented-out element", () => {
  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<ComicInfo>",
    "  <Series>Real series</Series>",
    "  <!-- <Series>Old series</Series> <Number>9</Number> -->",
    "  <Title>Chapter 1</Title>",
    "  <Notes><![CDATA[kept <!-- as written -->]]></Notes>",
    "</ComicInfo>",
  ].join("\n");

  it("reads the real elements, not the comment", () => {
    const doc = parseComicInfo(xml);
    assert.deepEqual(doc.order, ["Series", "Title", "Notes"]);
    assert.equal(doc.fields.Series, "Real series");
    assert.equal(doc.fields.Number, undefined);
    assert.equal(doc.fields.Notes, "kept <!-- as written -->");
  });

  it("keeps the real elements when another field is rewritten", () => {
    const doc = parseComicInfo(xml);
    const rewritten = parseComicInfo(
      renderComicInfoXml({
        values: { ...doc.fields, Title: "Chapter 2" },
        order: doc.order,
        rawInner: doc.rawInner,
        edited: ["Title"],
      })
    );
    assert.deepEqual(rewritten.fields, {
      Series: "Real series",
      Title: "Chapter 2",
      Notes: "kept <!-- as written -->",
    });
  });
});
