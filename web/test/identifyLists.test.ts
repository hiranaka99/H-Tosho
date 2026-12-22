import assert from "node:assert/strict";
import { test } from "node:test";
import { listsDiffer } from "../src/lib/identifyLists.js";

test("lists compare by their values, whatever the order or punctuation placement", () => {
  assert.equal(listsDiffer("Drama, Girl's Love", "Girls' Love, drama"), false);
  assert.equal(listsDiffer("Drama", "Drama, Romance"), true);
  assert.equal(listsDiffer("Drama, Comedy", "Drama, Romance"), true);
  assert.equal(listsDiffer("Alice, Bob", "Alice, Alice"), true);
  assert.equal(listsDiffer("Alice, Alice", "Alice, Bob"), true);
  assert.equal(listsDiffer("Alice, Alice", "Alice"), false);
});

test("names written outside the Latin alphabet count as values", () => {
  assert.equal(listsDiffer("藤本タツキ", "龍幸伸"), true);
  assert.equal(listsDiffer("尾田栄一郎, Eiichiro Oda", "Eiichiro Oda"), true);
  assert.equal(listsDiffer("Толстой", "Достоевский"), true);
  assert.equal(listsDiffer("추공, 장성락", "추공"), true);
  // The same names in another order, width or composed form are the same list.
  assert.equal(listsDiffer("추공, 장성락", "장성락, 추공"), false);
  assert.equal(listsDiffer("ﾎﾟｽﾄﾊﾞｽ", "ポストバス"), false);
  assert.equal(listsDiffer("藤本タツキ", "藤本 タツキ"), false);
});
