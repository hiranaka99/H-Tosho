// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WatchedSearch } from "../../server/src/contracts/following.ts";
import { WatchedTab } from "../src/pages/downloader/WatchedSearchControls.tsx";
import { queryKeys } from "../src/lib/queryKeys.ts";

function watch(id: number): WatchedSearch {
  return {
    id,
    source: "hitomi",
    query: `artist:watch-${id}`,
    displayName: null,
    pausedAt: null,
    intervalMinutes: null,
    notificationMode: "in-app",
    effectiveIntervalMinutes: 15,
    nextCheckAt: null,
    revision: 0,
    coverageLimit: 50,
    lastCheckedAt: null,
    lastResultCount: 0,
    seenCount: 0,
    lastNewCount: null,
    lastFindsAt: null,
    lastAttemptedAt: null,
    lastFailedAt: null,
    lastError: null,
    needsAccount: false,
    lastResults: [],
  };
}

function manageWatches() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  // Only rendering a sibling needs its label.
  const reads: string[] = [];
  const sibling = (id: number) => ({
    ...watch(id),
    get displayName() {
      reads.push(`watch ${id}`);
      return `Sibling ${id}`;
    },
  });
  const first = watch(10);
  first.lastResults = [{ galleryId: "123", title: "Latest find" }];
  client.setQueryData(queryKeys.watchedSearchesWithResults(), [
    first,
    sibling(11),
    sibling(20),
  ]);
  client.setQueryData(["settings"], { watchedSearchIntervalMinutes: 15 });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WatchedTab onOpenSearch={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  assert.deepEqual(new Set(reads), new Set(["watch 11", "watch 20"]));
  reads.length = 0;
  return { reads, first };
}

void test("expanding finds leaves sibling watches alone", () => {
  const { reads } = manageWatches();
  fireEvent.click(screen.getByRole("button", { name: /Show 1 latest finds/ }));
  assert.ok(screen.getByText("Latest find").closest(".cv-row"));
  assert.deepEqual(reads, []);
});

void test("an idle watch manager does not poll the listing", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json([])
  );
  manageWatches();
  act(() => t.mock.timers.tick(61_000));
  assert.equal(fetch.mock.callCount(), 0);
});

void test("pause, resume and rollback only update the affected watch", async (t) => {
  const { reads, first } = manageWatches();
  const replies = [
    Response.json({ ...first, pausedAt: "2026-11-02T00:00:00Z", revision: 1 }),
    Response.json({ ...first, revision: 2 }),
    Response.json({ error: "Pause unavailable" }, { status: 500 }),
  ];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  const button = screen.getByRole("button", {
    name: "Pause watch artist:watch-10",
  });
  const row = button.closest("[data-watched-search-id]");
  assert.ok(row);
  for (const pressed of ["true", "false", "false"]) {
    fireEvent.click(button);
    assert.equal(row.getAttribute("aria-busy"), "true");
    await waitFor(() => {
      assert.equal(row.getAttribute("aria-busy"), "false");
      assert.equal(button.getAttribute("aria-pressed"), pressed);
    });
    assert.deepEqual(reads, []);
  }
  assert.match(
    screen.getByRole("alert").textContent ?? "",
    /Pause unavailable/
  );
});

void test("opening and closing a watch editor leaves other watches alone", () => {
  const { reads } = manageWatches();
  const edit = screen.getByRole("button", {
    name: "Edit watch artist:watch-10",
  });
  fireEvent.click(edit);
  assert.ok(screen.getByLabelText("Watch name"));
  assert.deepEqual(reads, []);
  fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
  assert.ok(document.activeElement === edit);
  assert.deepEqual(reads, []);
});

void test("saving a watch restores focus and keeps the watch expanded", async (t) => {
  const { first } = manageWatches();
  // Happy DOM's request deadline otherwise keeps the test process alive for 30s.
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const renamed = { ...first, displayName: "Renamed", revision: 1 };
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: unknown, init?: RequestInit) =>
      Response.json(
        init?.method === "PATCH" ? renamed : [renamed, watch(11), watch(20)]
      )
  );
  fireEvent.click(screen.getByRole("button", { name: /Show 1 latest finds/ }));
  fireEvent.click(
    screen.getByRole("button", { name: "Edit watch artist:watch-10" })
  );
  fireEvent.change(screen.getByLabelText("Watch name"), {
    target: { value: "Renamed" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save watch" }));
  await waitFor(() => {
    const edit = screen.getByRole("button", { name: "Edit watch Renamed" });
    assert.ok(document.activeElement === edit);
  });
  assert.ok(screen.getByText("Latest find"));
});
