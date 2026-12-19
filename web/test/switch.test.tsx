// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fireEvent, render, screen } from "@testing-library/react";
import { Switch } from "../src/components/switch.tsx";

void test("Switch exposes its controlled value and ignores activation when disabled", () => {
  const changes: boolean[] = [];
  const props = {
    "aria-label": "Auto-match",
    onCheckedChange: (checked: boolean) => changes.push(checked),
  };
  const { rerender } = render(<Switch {...props} checked={false} />);
  const toggle = screen.getByRole("switch", { name: "Auto-match" });
  assert.ok(toggle instanceof HTMLButtonElement);
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  fireEvent.click(toggle);
  assert.deepEqual(changes, [true]);
  assert.equal(toggle.getAttribute("aria-checked"), "false");

  rerender(<Switch {...props} checked disabled />);
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  assert.ok(toggle.disabled);
  fireEvent.click(toggle);
  assert.deepEqual(changes, [true]);
});
