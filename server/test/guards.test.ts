import assert from "node:assert/strict";
import { test } from "node:test";
import {
  errnoCode,
  hasFields,
  hasOnlyKeys,
  anyOf,
  arrayOf,
  isNumber,
  mismatchPath,
  recordOf,
  isNonNegativeInteger,
  isPositiveId,
  isString,
  literal,
  nullable,
  objectOf,
  optional,
  isOneOf,
  isNullableString,
  isStringArray,
  isStringRecord,
  oneOf,
  parseJson,
  parseJsonArray,
  parseJsonRecord,
  pickValid,
  readField,
  rowOf,
  rowsOf,
  textList,
} from "../src/contracts/guards.js";

const MODES = ["in-app", "immediate"] as const;

test("a value is one of a list only when it equals a listed member", () => {
  assert.equal(isOneOf(MODES, "immediate"), true);
  assert.equal(isOneOf(MODES, "digest"), false);
  assert.equal(isOneOf(MODES, null), false);
  assert.equal(isOneOf([5, 15] as const, 15), true);
  assert.equal(isOneOf([5, 15] as const, "15"), false);
});

test("an errno code is read from a thrown error, and anything else has none", () => {
  const enoent = Object.assign(new Error("missing"), { code: "ENOENT" });
  assert.equal(errnoCode(enoent), "ENOENT");
  assert.equal(errnoCode(new Error("plain")), undefined);
  assert.equal(errnoCode({ code: 42 }), undefined);
  assert.equal(errnoCode("ENOENT"), undefined);
  assert.equal(errnoCode(null), undefined);
});

test("stored JSON parses to an unknown value, and malformed or missing text to undefined", () => {
  assert.deepEqual(parseJson('{"a":[1,"x"]}'), { a: [1, "x"] });
  assert.equal(parseJson("null"), null);
  assert.equal(parseJson("{not json"), undefined);
  assert.equal(parseJson(""), undefined);
  assert.equal(parseJson(null), undefined);
  assert.equal(parseJson(undefined), undefined);
});

test("a stored JSON object is returned only when the text holds an object", () => {
  assert.deepEqual(parseJsonRecord('{"digest":true}'), { digest: true });
  assert.equal(parseJsonRecord("[1,2]"), undefined);
  assert.equal(parseJsonRecord("null"), undefined);
  assert.equal(parseJsonRecord('"text"'), undefined);
  assert.equal(parseJsonRecord("{broken"), undefined);
});

test("an object has the declared fields only when each one has the declared type", () => {
  const shape = {
    name: "string",
    count: "number",
    note: "string | null",
  } as const;
  assert.equal(
    hasFields({ name: "a", count: 1, note: null, extra: 1 }, shape),
    true
  );
  assert.equal(hasFields({ name: "a", count: 1, note: "x" }, shape), true);
  assert.equal(hasFields({ name: "a", count: "1", note: null }, shape), false);
  assert.equal(hasFields({ name: "a", count: 1 }, shape), false);
  assert.equal(hasFields(null, shape), false);
});

test("query rows are returned when every row has the declared fields", () => {
  const rows: unknown[] = [{ name: "id" }, { name: "title" }];
  assert.deepEqual(
    rowsOf(rows, { name: "string" }).map((row) => row.name),
    ["id", "title"]
  );
});

test("a query row that lacks a declared field is reported, not passed on", () => {
  assert.throws(
    () => rowsOf([{ name: "id" }, { title: 1 }], { name: "string" }),
    /name/
  );
});

test("a single query row may be absent, but a present one must have the declared fields", () => {
  assert.equal(rowOf(undefined, { value_json: "string" }), undefined);
  assert.deepEqual(rowOf({ value_json: "{}" }, { value_json: "string" }), {
    value_json: "{}",
  });
  assert.throws(
    () => rowOf({ value_json: 3 }, { value_json: "string" }),
    /value_json/
  );
});

test("a list of strings is recognised only when every item is a string", () => {
  assert.equal(isStringArray(["a", ""]), true);
  assert.equal(isStringArray([]), true);
  assert.equal(isStringArray(["a", 1]), false);
  assert.equal(isStringArray("a"), false);
});

test("a stored value outside its literal list is reported with what it was", () => {
  assert.equal(oneOf(MODES, "in-app", "notification mode"), "in-app");
  assert.throws(
    () => oneOf(MODES, "digest", "notification mode"),
    /Unknown notification mode: "digest"/
  );
});

test("a field is read from any object, and from anything else is undefined", () => {
  assert.equal(readField({ name: "Tag" }, "name"), "Tag");
  assert.equal(readField({ title: "Tag" }, "name"), undefined);
  assert.equal(readField(["x"], "name"), undefined);
  assert.equal(readField("text", "length"), undefined);
  assert.equal(readField(null, "name"), undefined);
});

test("a revision is a whole number from zero up", () => {
  assert.equal(isNonNegativeInteger(0), true);
  assert.equal(isNonNegativeInteger(7), true);
  assert.equal(isNonNegativeInteger(-1), false);
  assert.equal(isNonNegativeInteger(1.5), false);
  assert.equal(isNonNegativeInteger("3"), false);
});

test("a stored list keeps its texts trimmed, counts numbers as text and skips anything else", () => {
  assert.deepEqual(textList([" Artist ", "", 42, null, { name: "x" }, "Tag"]), [
    "Artist",
    "42",
    "Tag",
  ]);
  assert.deepEqual(textList("Artist"), []);
  assert.deepEqual(textList(undefined), []);
});

test("an object of strings is recognised only when every value is a string", () => {
  assert.equal(isStringRecord({ a: "1", b: "" }), true);
  assert.equal(isStringRecord({}), true);
  assert.equal(isStringRecord({ a: 1 }), false);
  assert.equal(isStringRecord(["a"]), false);
});

test("nullable text is a string or null, and nothing else", () => {
  assert.equal(isNullableString("x"), true);
  assert.equal(isNullableString(null), true);
  assert.equal(isNullableString(undefined), false);
  assert.equal(isNullableString(0), false);
});

test("a shaped guard accepts values whose fields match, nested lists included", () => {
  const isEntry = objectOf({
    id: isPositiveId,
    title: nullable(isString),
    note: optional(isString),
    tags: arrayOf(isString),
    state: literal("queued", "done"),
  });
  assert.equal(
    isEntry({ id: 3, title: null, tags: ["a"], state: "done", extra: 1 }),
    true
  );
  assert.equal(
    isEntry({ id: 3, title: "x", note: "n", tags: [], state: "queued" }),
    true
  );
  assert.equal(
    isEntry({ id: 3, title: "x", tags: [5], state: "queued" }),
    false
  );
  assert.equal(isEntry({ id: 3, title: "x", tags: [], state: "lost" }), false);
  assert.equal(isEntry({ id: 3, tags: [], state: "done" }), false);
  assert.equal(isEntry([]), false);
  assert.equal(isEntry(null), false);
});

test("a mismatch names the path of the first failing field", () => {
  const isPage = objectOf({
    items: arrayOf(objectOf({ id: isPositiveId, title: isString })),
  });
  assert.equal(
    mismatchPath(isPage, { items: [{ id: 1, title: "a" }, { id: 2 }] }),
    "items[1].title"
  );
  assert.equal(mismatchPath(isPage, "nope"), "(root)");
  assert.equal(mismatchPath(isPage, { items: [] }), undefined);
  assert.equal(
    mismatchPath(objectOf({ last: nullable(objectOf({ flag: isString })) }), {
      last: { flag: 123 },
    }),
    "last.flag"
  );
});

test("a union accepts any of its members, and a map checks every value", () => {
  const isEvent = anyOf(
    objectOf({ type: literal("progress"), done: isNumber }),
    objectOf({ type: literal("error"), error: isString })
  );
  assert.equal(isEvent({ type: "progress", done: 2 }), true);
  assert.equal(isEvent({ type: "error", error: "x" }), true);
  assert.equal(isEvent({ type: "error", done: 2 }), false);
  assert.equal(isNumber(Number.NaN), false);

  const isCounts = recordOf(isNumber);
  assert.equal(isCounts({ a: 1, b: 2 }), true);
  assert.equal(isCounts({ a: 1, b: "2" }), false);
  assert.equal(mismatchPath(isCounts, { a: 1, b: "2" }), "b");
  assert.equal(
    mismatchPath(recordOf(objectOf({ items: arrayOf(isNumber) })), {
      a: { items: [1] },
      b: { items: [1, "bad"] },
    }),
    "b.items[1]"
  );
  assert.equal(
    isCounts(Object.assign(Object.create({ bad: "x" }), { ok: 42 })),
    true,
    "inherited properties are ignored"
  );
});

test("picking keeps the fields that pass and leaves the others out", () => {
  const shape = { name: isString, note: isNullableString, count: isNumber };
  const picked = pickValid(
    { count: "3", note: null, name: "a", extra: true },
    shape
  );
  assert.deepEqual(picked, { name: "a", note: null });
  assert.deepEqual(Object.keys(picked), ["name", "note"], "the shape's order");
  assert.deepEqual(pickValid(null, shape), {});
});

test("stored text that is not a list reads as an empty one", () => {
  assert.deepEqual(parseJsonArray('["a", 1]'), ["a", 1]);
  for (const text of ['{"a":1}', "null", "[", "", null, undefined])
    assert.deepEqual(parseJsonArray(text), []);
});

test("a key outside the list is noticed", () => {
  assert.equal(hasOnlyKeys({ a: 1 }, ["a", "b"]), true);
  assert.equal(hasOnlyKeys({ a: 1, c: undefined }, ["a", "b"]), false);
});
