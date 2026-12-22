import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cn } from "../src/lib/utils.js";

test("the closed mobile drawer pauses progress stripes and error pulses", () => {
  const css = readFileSync(
    new URL("../src/index.css", import.meta.url),
    "utf8"
  );
  const mobile = css.match(/@media \(max-width: 1023px\) \{([\s\S]*?)\n\}/g);
  const rule = mobile
    ?.join("\n")
    .match(
      /\.app-nav-drawer:not\(\.app-nav-open\)[^{]+\{\s*animation-play-state: paused;/
    )?.[0];
  assert.ok(rule);
  // Pseudo-elements inside :is() are ignored by browsers.
  assert.match(
    rule,
    /\.app-nav-drawer:not\(\.app-nav-open\)\s+\.progress-stripes::after/
  );
  assert.match(rule, /\.animate-pulse-soft\b/);
});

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

test("Tailwind 4 variable shorthand and state-specific overrides merge independently", () => {
  assert.equal(cn("bg-(--card-bg)", "bg-(--popover-bg)"), "bg-(--popover-bg)");
  assert.equal(
    cn(
      "bg-surface hover:bg-surface data-[state=checked]:translate-x-5",
      "hover:bg-surface-2 data-[state=checked]:translate-x-0.5"
    ),
    "bg-surface hover:bg-surface-2 data-[state=checked]:translate-x-0.5"
  );
});
