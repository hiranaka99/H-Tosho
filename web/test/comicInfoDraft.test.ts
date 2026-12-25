import "./dom.ts";

import assert from "node:assert/strict";
import { test } from "node:test";

const { changedComicInfoFields, createComicInfoDraft, editComicInfoField } =
  await import("../src/lib/comicInfoDraft.js");

test("a repeated tag shows its last value and nested tags are left out", () => {
  const draft = createComicInfoDraft(
    "<ComicInfo><Writer>One</Writer><Writer>Two</Writer><Pages><Page/></Pages></ComicInfo>"
  );
  assert.deepEqual(draft.values, { Writer: "Two" });
  assert.deepEqual(draft.fileFields, ["Writer"]);
  assert.deepEqual(changedComicInfoFields(draft), []);
});

test("clearing a field counts as a change, and typing it back does not", () => {
  const draft = createComicInfoDraft(
    "<ComicInfo><Series>Name</Series></ComicInfo>"
  );
  const cleared = editComicInfoField(draft, "Series", "  ");
  assert.equal(cleared.values.Series, "");
  assert.deepEqual(changedComicInfoFields(cleared), ["Series"]);
  assert.deepEqual(
    changedComicInfoFields(editComicInfoField(cleared, "Series", "Name")),
    []
  );
  assert.deepEqual(
    changedComicInfoFields(editComicInfoField(draft, "Genre", " ")),
    []
  );
});

test("a file with other XML cannot be edited", () => {
  const draft = createComicInfoDraft("<Other/>");
  assert.match(draft.error ?? "", /not valid XML/);
  assert.equal(editComicInfoField(draft, "Series", "Name"), draft);
});
