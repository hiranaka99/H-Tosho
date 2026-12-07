// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  WatchedSearch,
  WatchedSearchFolder,
} from "../../server/src/contracts/following.ts";
import { FollowingFolders } from "../src/pages/downloader/FollowingOrganization.tsx";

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
