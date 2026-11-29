import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTags } from "../src/downloader/util.js";

test("a numeric reference beyond U+10FFFF stays as written instead of throwing", () => {
  assert.equal(stripTags("Title &#99999999; x"), "Title &#99999999; x");
  assert.equal(stripTags("&#x110000;"), "&#x110000;");
});

test("a numeric reference to a character XML text cannot hold stays as written", () => {
  assert.equal(stripTags("a&#0;b"), "a&#0;b");
  assert.equal(stripTags("a&#1;b"), "a&#1;b");
  assert.equal(stripTags("a&#xD800;b"), "a&#xD800;b");
  assert.equal(stripTags("a&#xFFFE;b"), "a&#xFFFE;b");
});

test("valid numeric references still decode", () => {
  assert.equal(stripTags("&#x65E5;&#26412;"), "日本");
  assert.equal(stripTags("Rock &#39;n&#39; Roll"), "Rock 'n' Roll");
  assert.equal(stripTags("&#x1F600;"), "😀");
  assert.equal(stripTags("&#X65E5;"), "日");
});

test("a decimal reference with letters in it stays as written", () => {
  assert.equal(stripTags("&#65a;"), "&#65a;");
});
