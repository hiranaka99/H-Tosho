import assert from "node:assert/strict";
import { test } from "node:test";
import { cn } from "../src/lib/utils.js";

test("shared controls accept size overrides while preserving color and font-size tokens", () => {
  assert.equal(
    cn(
      "h-9 w-9 px-3 text-sm bg-surface",
      "h-11 w-11 px-0 text-base bg-primary-button"
    ),
    "h-11 w-11 px-0 text-base bg-primary-button"
  );
  assert.equal(
    cn("text-sm text-muted", "text-primary"),
    "text-sm text-primary"
  );
  assert.equal(
    cn("border border-border-2", "border-danger"),
    "border border-danger"
  );
});
