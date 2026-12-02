import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { parseCommonQuery } = await import("../src/services/unifiedQuery.js");

const parsed = (raw: string) => {
  const { query, error } = parseCommonQuery(raw);
  assert.equal(error, undefined, `${raw} should parse`);
  return query!;
};

describe("unified search: a dash between words", () => {
  it("is a separator, so the word after it is still searched", () => {
    const query = parsed("Sword Art - Extra");
    assert.deepEqual(query.keywords, ["Sword", "Art", "Extra"]);
    assert.deepEqual(query.exclusions, []);
  });

  it("is a separator in every dash form a pasted title uses", () => {
    for (const dash of ["-", "–", "—", "--"]) {
      const query = parsed(`Sword ${dash} Extra`);
      assert.deepEqual(query.keywords, ["Sword", "Extra"], dash);
      assert.deepEqual(query.exclusions, [], dash);
    }
  });

  it("still excludes the term it is attached to", () => {
    const query = parsed('Sword -Extra -"side story" -artist:"two words"');
    assert.deepEqual(query.keywords, ["Sword"]);
    assert.deepEqual(query.exclusions, [
      { namespace: null, value: "Extra" },
      { namespace: null, value: "side story" },
      { namespace: "artist", value: "two words" },
    ]);
  });

  it("does not carry an exclusion from an empty filter to the next word", () => {
    const query = parsed("-artist: Extra");
    assert.deepEqual(query.keywords, ["Extra"]);
    assert.deepEqual(query.exclusions, []);
  });

  it("asks for a query when only dashes were entered", () => {
    assert.equal(parseCommonQuery(" - ").error, "Enter a search query.");
  });
});
