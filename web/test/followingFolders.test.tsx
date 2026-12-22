// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  WatchedSearch,
  WatchedSearchFolder,
} from "../../server/src/contracts/following.ts";
import { FollowingFolders } from "../src/pages/downloader/FollowingOrganization.tsx";
import { WatchedTab } from "../src/pages/downloader/WatchedSearchControls.tsx";
import { queryKeys } from "../src/lib/queryKeys.ts";

function folder(id: number, name: string): WatchedSearchFolder {
  return {
    id,
    name,
    position: id,
    revision: 0,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
  };
}

function watch(id: number, folderId: number | null): WatchedSearch {
  return {
    id,
    source: "hitomi",
    query: `artist:watch-${id}`,
    displayName: null,
    folderId,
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

const folders = [folder(1, "Artists"), folder(2, "Favorites")];

function manageWatches() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  // Only rendering a sibling needs its label. Regrouping by id is fine.
  const reads: string[] = [];
  const sibling = (id: number, folderId: number) => ({
    ...watch(id, folderId),
    get displayName() {
      reads.push(`watch ${id}`);
      return `Sibling ${id}`;
    },
  });
  const first = watch(10, 1);
  first.lastResults = [{ galleryId: "123", title: "Latest find" }];
  client.setQueryData(queryKeys.watchedSearchesWithResults(), [
    first,
    sibling(11, 1),
    sibling(20, 2),
  ]);
  client.setQueryData(queryKeys.watchedSearchFolders(), [
    folders[0],
    {
      ...folders[1],
      get name() {
        reads.push("folder 2");
        return "Favorites";
      },
    },
  ]);
  client.setQueryData(["settings"], { watchedSearchIntervalMinutes: 15 });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WatchedTab onOpenSearch={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  assert.deepEqual(
    new Set(reads),
    new Set(["folder 2", "watch 11", "watch 20"])
  );
  reads.length = 0;
  return { reads, first, client };
}

void test("expanding finds leaves sibling watches and folders alone", () => {
  const { reads } = manageWatches();
  fireEvent.click(screen.getByRole("button", { name: /Show 1 latest finds/ }));
  assert.ok(screen.getByText("Latest find").closest(".cv-row"));
  assert.deepEqual(reads, []);
});

void test("an idle watch manager does not poll either listing", (t) => {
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

void test("editing a watch blocks drag without updating other watches or folders", () => {
  const { reads } = manageWatches();
  const edit = screen.getByRole("button", {
    name: "Edit watch artist:watch-10",
  });
  const handle = screen.getByRole("button", { name: "Move watch Sibling 11" });
  fireEvent.click(edit);
  assert.ok(screen.getByLabelText("Watch name"));
  // The new folder selector needs one label per option.
  assert.ok(screen.getByRole("option", { name: "Favorites" }));
  assert.deepEqual(reads, ["folder 2"]);
  reads.length = 0;
  assert.equal(handle.hasAttribute("disabled"), false);
  assert.equal(
    fireEvent.dragStart(handle, { dataTransfer: new DataTransfer() }),
    false
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
  assert.ok(document.activeElement === edit);
  assert.deepEqual(reads, []);
  assert.ok(fireEvent.dragStart(handle, { dataTransfer: new DataTransfer() }));
  assert.ok(screen.getAllByText("Drop here").length);
});

void test("a new folder updates the open selector without rendering sibling watches", async () => {
  const { client, reads } = manageWatches();
  fireEvent.click(
    screen.getByRole("button", { name: "Edit watch artist:watch-10" })
  );
  reads.length = 0;
  client.setQueryData(queryKeys.watchedSearchFolders(), [
    ...folders,
    folder(3, "New folder"),
  ]);
  await screen.findByRole("option", { name: "New folder" });
  assert.deepEqual(
    reads.filter((label) => label.startsWith("watch")),
    []
  );
});

void test("removing the edited watch releases the drag guard", async () => {
  const { client } = manageWatches();
  fireEvent.click(
    screen.getByRole("button", { name: "Edit watch artist:watch-10" })
  );
  client.setQueryData(queryKeys.watchedSearchesWithResults(), [watch(11, 1)]);
  const handle = await screen.findByRole("button", {
    name: "Move watch artist:watch-11",
  });
  assert.ok(!screen.queryByLabelText("Watch name"));
  assert.ok(fireEvent.dragStart(handle, { dataTransfer: new DataTransfer() }));
});

void test("saving into another folder restores focus and keeps the watch expanded", async (t) => {
  const { first } = manageWatches();
  // Happy DOM's request deadline otherwise keeps the test process alive for 30s.
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const moved = { ...first, folderId: 2, revision: 1 };
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: unknown, init?: RequestInit) =>
      Response.json(
        init?.method === "PATCH" ? moved : [moved, watch(11, 1), watch(20, 2)]
      )
  );
  fireEvent.click(screen.getByRole("button", { name: /Show 1 latest finds/ }));
  fireEvent.click(
    screen.getByRole("button", { name: "Move watch artist:watch-10" })
  );
  fireEvent.change(screen.getByLabelText("Folder"), { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: "Save watch" }));
  await waitFor(() => {
    const edit = screen.getByRole("button", {
      name: "Edit watch artist:watch-10",
    });
    assert.ok(edit.closest('[data-watch-folder-id="2"]'));
    assert.ok(document.activeElement === edit);
  });
  assert.ok(screen.getByText("Latest find"));
});

function setup(watches: WatchedSearch[]) {
  const rendered: number[] = [];
  const renderWatch = (item: WatchedSearch) => {
    rendered.push(item.id);
    return (
      <div key={item.id} data-watched-search-id={item.id}>
        {item.displayName ?? item.query}
      </div>
    );
  };
  const client = new QueryClient();
  const tree = (
    nextWatches: WatchedSearch[],
    draggedWatch: WatchedSearch | null = null
  ): React.ReactElement => (
    <QueryClientProvider client={client}>
      <FollowingFolders
        folders={folders}
        watches={nextWatches}
        watchesReady
        renderWatch={renderWatch}
        onRefresh={async () => undefined}
        draggedWatch={draggedWatch}
        movePending={false}
        onMoveWatch={() => undefined}
      />
    </QueryClientProvider>
  );
  const view = render(tree(watches));
  return { rendered, view, tree };
}

void test("a watch change re-renders only the folder holding that watch", () => {
  const watches = [watch(10, 1), watch(20, 2), watch(30, null)];
  const { rendered, view, tree } = setup(watches);
  assert.deepEqual(rendered, [10, 20, 30]);
  rendered.length = 0;
  const renamed = { ...watches[0], displayName: "Renamed", revision: 1 };
  view.rerender(tree([renamed, watches[1], watches[2]]));
  assert.deepEqual(rendered, [10]);
  assert.ok(screen.getByText("Renamed"));
});

void test("starting a drag marks drop targets without re-rendering watch rows", () => {
  const watches = [watch(10, 1), watch(20, 2), watch(30, null)];
  const { rendered, view, tree } = setup(watches);
  rendered.length = 0;
  view.rerender(tree(watches, watches[2]));
  assert.deepEqual(rendered, []);
  assert.equal(screen.getAllByText("Drop here").length, 2);
  view.rerender(tree(watches, null));
  assert.deepEqual(rendered, []);
  assert.equal(screen.queryAllByText("Drop here").length, 0);
});
