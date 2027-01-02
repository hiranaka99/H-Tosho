import "./dom.ts";
import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { act, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "./render.tsx";
import { GallerySearchInput } from "../src/components/GallerySearchInput.tsx";

afterEach(() => mock.restoreAll());

function renderSearchInput(value: string) {
  const lookups: unknown[] = [];
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/doujin/suggestions");
    assert.equal(init.method, "POST");
    assert.ok(typeof init.body === "string");
    lookups.push(JSON.parse(init.body));
    return Response.json([]);
  });
  renderWithProviders(
    <GallerySearchInput
      value={value}
      onChange={() => undefined}
      source="hitomi"
      label="Search galleries"
      placeholder="Search"
      clearLabel="Clear search"
    />
  );
  const input = screen.getByLabelText("Search galleries");
  assert.ok(input instanceof HTMLInputElement);
  return { input, lookups };
}

test("autocomplete looks up the term under a caret moved by code", async () => {
  const { input, lookups } = renderSearchInput("mi tag:landscape");
  await act(async () => {
    input.focus();
    input.setSelectionRange(2, 2);
  });
  // Focus may first look up the term at the end; the moved caret's term follows.
  await waitFor(() =>
    assert.partialDeepStrictEqual(lookups.at(-1), {
      source: "hitomi",
      query: "mi",
    })
  );
});
