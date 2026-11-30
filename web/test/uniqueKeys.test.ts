import assert from "node:assert/strict";
import { test } from "node:test";
import { withUniqueKeys } from "../src/lib/utils.js";

test("repeated items get numbered keys in the order they appear", () => {
  assert.deepEqual(
    withUniqueKeys(["full color", "english", "full color"], (tag) => tag),
    [
      { key: "full color", item: "full color" },
      { key: "english", item: "english" },
      { key: "full color#2", item: "full color" },
    ]
  );
});

test("a key that looks like a numbered repeat stays unique", () => {
  const keys = withUniqueKeys(["a", "a#2", "a"], (value) => value).map(
    (entry) => entry.key
  );
  assert.equal(new Set(keys).size, 3);
});
