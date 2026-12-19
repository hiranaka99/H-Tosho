// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { GallerySearchInput } from "../src/components/GallerySearchInput.tsx";
import { api } from "../src/lib/api.ts";

afterEach(() => mock.restoreAll());

function renderSearchInput(value: string) {
  const lookups: string[] = [];
  mock.method(
    api,
    "doujinSuggestions",
    async (_source: unknown, query: string) => {
      lookups.push(query);
      return [];
    }
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <GallerySearchInput
        value={value}
        onChange={() => undefined}
        source="hitomi"
        label="Search galleries"
        placeholder="Search"
        clearLabel="Clear search"
      />
    </QueryClientProvider>
  );
  const input = screen.getByLabelText("Search galleries");
  assert.ok(input instanceof HTMLInputElement);
  return { input, lookups };
}

void test("autocomplete looks up the term under a caret moved by code", async () => {
  const { input, lookups } = renderSearchInput("mi tag:landscape");
  await act(async () => {
    input.focus();
    input.setSelectionRange(2, 2);
  });
  // Focus may first look up the term at the end; the moved caret's term follows.
  await waitFor(() => assert.equal(lookups.at(-1), "mi"));
});
