import test from "node:test";
import assert from "node:assert/strict";
import { archiveTrail } from "../src/lib/archiveTrail";
test("Breadcrumbs only use visited ancestors in the active root", () => {
  assert.deepEqual(
    archiveTrail(
      ["/books"],
      ["/books/a", "/books/ab", "/books/ab/ab", "/else"],
      "/books/ab/ab/c"
    ),
    ["/books", "/books/ab", "/books/ab/ab", "/books/ab/ab/c"]
  );
  assert.deepEqual(archiveTrail(["C:\\Books"], [], "C:\\Books\\A\\B"), [
    "C:\\Books",
    "C:\\Books\\A\\B",
  ]);
  assert.deepEqual(archiveTrail(["/one"], ["/one"], "/other"), ["/other"]);
});
