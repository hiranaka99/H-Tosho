import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileBasename, timeAgo, withUniqueKeys } from "../src/lib/utils.js";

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

test("relative times count from the browser's clock", (t) => {
  mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-19T10:00:00Z"),
  });
  t.after(() => mock.timers.reset());
  assert.equal(timeAgo("2026-12-19T09:59:30Z"), "30s ago");
  assert.equal(timeAgo("2026-12-19T09:15:00Z"), "45m ago");
  // SQLite's own timestamps are UTC without saying so.
  assert.equal(timeAgo("2026-12-19 07:00:00"), "3h ago");
  assert.equal(timeAgo("2026-12-12T10:00:00Z"), "7d ago");
  assert.equal(timeAgo(null), "—");
  assert.equal(timeAgo("not a date"), "not a date");
});

test("a time the server stamped just ahead of the browser's clock is not in the future", (t) => {
  mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-19T10:00:00Z"),
  });
  t.after(() => mock.timers.reset());
  // The browser's clock runs three seconds behind the server's.
  assert.equal(timeAgo("2026-12-19T10:00:03Z"), "0s ago");
  assert.equal(timeAgo("2026-12-19 10:00:03"), "0s ago");
});

test("fileBasename handles POSIX, Windows, and trailing-slash paths", () => {
  assert.equal(fileBasename("/library/Series/Ch 01.cbz"), "Ch 01.cbz");
  assert.equal(fileBasename("C:\\Downloads\\Vol 2.cbz"), "Vol 2.cbz");
  assert.equal(fileBasename("/library/Series/"), "Series");
  assert.equal(fileBasename("single.cbz"), "single.cbz");
});
