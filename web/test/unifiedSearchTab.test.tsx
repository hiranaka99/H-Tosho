// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { UnifiedSearchPage } from "../../server/src/contracts/doujin.ts";
import { isRecord } from "../../server/src/contracts/guards.ts";
import { UnifiedSearchTab } from "../src/pages/downloader/UnifiedSearchTab.tsx";
import { useUnifiedSearch } from "../src/pages/downloader/useUnifiedSearch.ts";

beforeEach(() => sessionStorage.clear());
afterEach(cleanup);
const { serve } = mockPageApi();

/** The last page of a search, with one card. */
const lastPage: UnifiedSearchPage = {
  items: [
    {
      entryId: "e-1",
      primary: {
        source: "hitomi",
        galleryId: "g-1",
        title: "Card",
        coverUrl: null,
        tags: [],
        artists: [],
        language: "english",
        pageCount: 1,
        url: null,
        uploadedAt: null,
      },
      variants: [],
    },
  ],
  updates: [],
  nextCursor: null,
  hasMore: false,
  loadedUniqueCount: 1,
  providers: [],
};

const nothing = () => undefined;

function Tab() {
  const unified = useUnifiedSearch(true, null);
  return (
    <UnifiedSearchTab
      unified={unified}
      onStartSearch={unified.startSearch}
      scopeControl={null}
      onOpenEntry={nothing}
      onDownload={nothing}
      downloadStatus="ready"
      startingKeys={new Set()}
      ownershipFor={() => ({ type: "available" })}
      selectedEntryIds={new Set()}
      onToggleGroup={nothing}
      selectMode={false}
      onToggleSelectMode={nothing}
      selectionActions={{
        items: [],
        onMerge: nothing,
        onMergeInto: nothing,
        onRemove: nothing,
        onClear: nothing,
        onCancel: nothing,
      }}
      showSelection={false}
    />
  );
}

/** The All sources tab itself, after searching `query`. */
async function renderTab(query: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Tab />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const input = screen.getByLabelText("Search galleries");
  assert.match(
    document.getElementById(input.getAttribute("aria-describedby") ?? "")
      ?.textContent ?? "",
    /language:, tag:, female:, male: ·/
  );
  fireEvent.change(input, { target: { value: query } });
  const form = input.closest("form");
  assert.ok(form);
  fireEvent.submit(form);
  return screen.findByRole("group", {
    name: "Provider status for this search",
  });
}

const NOTE =
  "nHentai doesn't separate male and female tags, so this matches both.";

void test("a source that ran shows its note beside its name, without Retry or an alert", async () => {
  serve("POST /api/doujin/search/unified", () => ({
    ...lastPage,
    providers: [
      { source: "hitomi", status: "exhausted", retryable: false },
      {
        source: "nhentai",
        status: "exhausted",
        message: NOTE,
        retryable: false,
      },
    ],
  }));
  const status = await renderTab("female:glasses");
  await within(status).findByText(/^Searched Hitomi/);
  assert.match(status.textContent, new RegExp(`nHentai: ${NOTE}`));
  assert.equal(
    within(status).getByText("Searched Hitomi.la").textContent,
    "Searched Hitomi.la",
    "a source with a note is not listed twice"
  );
  assert.equal(screen.queryByRole("button", { name: /Retry/ }), null);
  assert.equal(screen.queryByRole("alert"), null);
});

void test("a page without matches still offers Load more, and says why a source was skipped", async () => {
  serve("POST /api/doujin/search/unified", ({ body }) => {
    assert.ok(isRecord(body));
    return body.cursor === undefined
      ? {
          ...lastPage,
          nextCursor: "c-1",
          hasMore: true,
          items: [],
          loadedUniqueCount: 0,
          providers: [
            { source: "hitomi", status: "success", retryable: false },
            {
              source: "nhentai",
              status: "unsupported-query",
              message: "This can't be searched there.",
              retryable: false,
            },
          ],
        }
      : lastPage;
  });
  const status = await renderTab('"rare phrase"');
  await waitFor(() =>
    assert.match(status.textContent, /This can't be searched there\./)
  );
  assert.equal(screen.queryByText("No results"), null);
  fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
  await screen.findByText("Card");
});
