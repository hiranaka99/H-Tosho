import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Disclosure } from "../src/components/ui.tsx";

/** Opens or closes a native <details> the way a click on its summary does. */
async function toggle(details: HTMLDetailsElement, open: boolean) {
  await act(async () => {
    details.open = open;
    fireEvent(details, new Event("toggle"));
  });
}

test("a lazy disclosure mounts its content on first open and keeps it afterwards", async () => {
  render(
    <Disclosure label="Logs" lazy>
      <p>Log history</p>
    </Disclosure>
  );
  const details = screen.getByText("Logs").closest("details");
  assert.ok(details instanceof HTMLDetailsElement);
  assert.equal(details.textContent, "Logs");

  await toggle(details, true);
  assert.equal(details.textContent, "LogsLog history");

  await toggle(details, false);
  assert.equal(details.textContent, "LogsLog history");
});

test("a lazy disclosure that starts open shows its content immediately", () => {
  render(
    <Disclosure label="Logs" lazy open>
      <p>Log history</p>
    </Disclosure>
  );
  assert.equal(document.body.textContent, "LogsLog history");
});

test("a disclosure without lazy mounts its collapsed content", () => {
  render(
    <Disclosure label="Timing">
      <p>Took five minutes</p>
    </Disclosure>
  );
  assert.equal(document.body.textContent, "TimingTook five minutes");
});
