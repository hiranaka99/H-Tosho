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
import WatchesView from "../src/pages/downloader/WatchesView.tsx";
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
    lastNewCount: null,
    lastFindsAt: null,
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
        <WatchesView onOpenSearch={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  assert.deepEqual(new Set(reads), new Set(["watch 11", "watch 20"]));
  reads.length = 0;
  return { reads, first };
}

async function openEditor(name: string) {
  const menu = screen.getByRole("button", { name: `Actions for ${name}` });
  fireEvent.keyDown(menu, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit watch" }));
  await screen.findByLabelText("Watch name");
  return menu;
}

test("expanding finds leaves sibling watches alone", () => {
  const { reads } = manageWatches();
  fireEvent.click(screen.getByRole("button", { name: /Show 1 latest finds/ }));
  assert.ok(screen.getByText("Latest find").closest(".cv-row"));
  assert.deepEqual(reads, []);
});

test("an idle watch manager does not poll the listing", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json([])
  );
  manageWatches();
  act(() => t.mock.timers.tick(61_000));
  assert.equal(fetch.mock.callCount(), 0);
});

test("pause, resume and rollback only update the affected watch", async (t) => {
  const { reads, first } = manageWatches();
  const replies = [
    Response.json({ ...first, pausedAt: "2026-11-02T00:00:00Z", revision: 1 }),
    Response.json({ ...first, revision: 2 }),
    Response.json({ error: "Pause unavailable" }, { status: 500 }),
  ];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  const button = screen.getByRole("switch", {
    name: "Check artist:watch-10 automatically",
  });
  const row = button.closest("[data-watched-search-id]");
  assert.ok(row);
  for (const checked of ["false", "true", "true"]) {
    fireEvent.click(button);
    assert.equal(row.getAttribute("aria-busy"), "true");
    await waitFor(() => {
      assert.equal(row.getAttribute("aria-busy"), "false");
      assert.equal(button.getAttribute("aria-checked"), checked);
    });
    assert.deepEqual(reads, []);
  }
  assert.match(
    screen.getByRole("alert").textContent ?? "",
    /Pause unavailable/
  );
});

test("choosing an interval shows at once and rolls back when it fails", async (t) => {
  const { reads } = manageWatches();
  let answer!: (response: Response) => void;
  const reply = new Promise<Response>((resolve) => {
    answer = resolve;
  });
  const bodies: unknown[] = [];
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    (_input: unknown, init?: RequestInit) => {
      if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
      return reply;
    }
  );
  const interval = screen.getByLabelText<HTMLSelectElement>(
    "Check interval for artist:watch-10"
  );
  assert.equal(interval.value, "");
  fireEvent.change(interval, { target: { value: "60" } });
  await waitFor(() => assert.equal(fetch.mock.callCount(), 1));
  assert.equal(interval.value, "60");
  assert.deepEqual(bodies, [{ expectedRevision: 0, intervalMinutes: 60 }]);
  answer(Response.json({ error: "Interval unavailable" }, { status: 500 }));
  await screen.findByText("Interval unavailable");
  assert.equal(interval.value, "");
  assert.deepEqual(reads, []);
});

test("selecting a watch leaves other watches alone", () => {
  const { reads } = manageWatches();
  fireEvent.click(screen.getByLabelText("Select artist:watch-10"));
  assert.ok(screen.getByText("1 selected"));
  assert.deepEqual(reads, []);
});

test("opening and closing a watch editor leaves other watches alone", async () => {
  const { reads } = manageWatches();
  const menu = await openEditor("artist:watch-10");
  assert.deepEqual(reads, []);
  fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
  assert.ok(document.activeElement === menu);
  assert.deepEqual(reads, []);
});

test("saving a watch restores focus and keeps the watch expanded", async (t) => {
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
  await openEditor("artist:watch-10");
  fireEvent.change(screen.getByLabelText("Watch name"), {
    target: { value: "Renamed" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save watch" }));
  await waitFor(() => {
    const menu = screen.getByRole("button", { name: "Actions for Renamed" });
    assert.ok(document.activeElement === menu);
  });
  assert.ok(screen.getByText("Latest find"));
});
