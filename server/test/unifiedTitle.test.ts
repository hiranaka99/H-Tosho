import assert from "node:assert/strict";
import { test } from "node:test";
import { readWorkTitles } from "../src/services/unifiedTitle.js";

/** The key of the title as a whole, or undefined when it names no work. */
const key = (title: string, artist = "Sample Artist") =>
  readWorkTitles({ title, credits: [artist], language: "english", tags: [] })
    .keys.values()
    .next().value;

test("catalogue prefixes match within the same censorship edition", () => {
  const expected = key("Sample Story 2 [Uncensored]");
  for (const title of [
    "[Sample Artist] Sample Story 2 [English] [Uncensored]",
    "(C103) [Sample Artist] Sample Story 2 [Digital] [Decensored]",
    "Sample Story 2 - Uncensored Version",
    "Sample Story 2 【Decensored】",
    "Sample Story 2 [De-censored by Sample Group]",
  ])
    assert.equal(key(title), expected, title);
  assert.equal(
    key("Ｓａｍｐｌｅ Story 2 [English Translation]"),
    key("Sample Story 2")
  );
  assert.equal(
    key("[Sample Artist] Sample Story 2 (Censored)"),
    key("Sample Story 2 [Censored]")
  );
});

test("credits may contain numbers and need not match the artist", () => {
  assert.equal(key("[MM] Sample Story 2"), key("Sample Story 2"));
  assert.equal(key("[MM 2] Sample Story 2", "mmchair"), key("Sample Story 2"));
});

test("leading artist, circle and nested credits are independent of length and artist aliases", () => {
  for (const prefix of [
    "[A]",
    "[MM]",
    "[An Entirely Unrelated Pen Name]",
    "[Different Artist]",
    "[40010 1-GO (Shimanto Shisakugata)]",
    "[Circle [Artist Alias]]",
    "[Long Studio Name (Another Pen Name)] [Another Circle]",
    "(C103) 【全角サークル (別名)】 [Another Alias]",
    "［A Fullwidth Studio Name (Artist)］",
  ])
    assert.equal(
      key(`${prefix} Sample Story 2 [English]`),
      key("Sample Story 2"),
      prefix
    );
  assert.equal(
    key("[Chapter 2] [An Unrelated Alias] Sample Story"),
    key("[Chapter 2] Sample Story")
  );
  assert.equal(
    key("[Full Color] [An Unrelated Alias] Sample Story"),
    key("[Full Color] Sample Story")
  );
  assert.equal(
    key("[Long Studio Name (Another Pen Name)] [English]"),
    undefined,
    "credit-only titles cannot identify a work"
  );
  assert.notEqual(
    key("[Unclosed Credit Sample Story 2"),
    key("Sample Story 2")
  );
  assert.equal(
    key("[Credit (Mismatched] Sample Story 2"),
    key("Sample Story 2")
  );
});

test("circle credits and bilingual separator punctuation normalize within the same edition", () => {
  const artist = "shimanto shisakugata";
  const hitomi =
    "Saten-san Onsen Report o Suru Natsu - Saten-san; A Hot Spring Report (decensored)";
  const other =
    "[40010 1-GO (Shimanto Shisakugata)] Saten-san Onsen Report o Suru Natsu | Saten-san; A Hot Spring Report [English] [Uncensored]";
  assert.equal(key(hitomi, artist), key(other, artist));
  assert.notEqual(
    key(hitomi, artist),
    key(other.replace(" [Uncensored]", ""), artist)
  );
});

test("meaningful titles, chapters, and other editions are preserved", () => {
  for (const title of [
    "Sample Story 3",
    "Sample Story 2 [Chapter 1]",
    "Sample Story 2 [Rewrite]",
    "Sample Story 2 [French]",
    "Uncensored Sample Story 2",
    "[Chapter 1] Sample Story 2",
    "[Part 2] Sample Story 2",
    "[Vol.2] Sample Story 2",
    "[Rewrite] Sample Story 2",
    "[French] Sample Story 2",
    "[Translator A] Sample Story 2",
    "[v2] Sample Story 2",
    "[2] Sample Story 2",
    "(The Beginning) Sample Story 2",
  ])
    assert.notEqual(key(title), key("Sample Story 2"), title);
  assert.notEqual(key("Café"), key("Caf"));
  assert.equal(
    key("[Uncensored] [English]"),
    undefined,
    "annotation-only titles cannot identify a work"
  );
});
