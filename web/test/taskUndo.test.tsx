import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent } from "@testing-library/react";
import TaskUndoPreview from "../src/components/TaskUndoPreview";

test("a failed page can be retried without losing the previous page", async (t) => {
  const item = {
    seriesId: 10,
    name: "Morning",
    operationId: "a",
    review: "review-one",
    skipReason: null,
    fields: [],
    covers: [],
    coverProtected: false,
    unavailableCovers: 1,
    archiveCount: 0,
  };
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  let failed = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("after=10")) {
      if (!failed) {
        failed = true;
        return Response.json({ error: "Offline" }, { status: 503 });
      }
      return Response.json({
        items: [
          {
            ...item,
            name: "Dusk",
            seriesId: 12,
            review: null,
            skipReason: "Series edited since this Task.",
          },
        ],
        nextCursor: null,
      });
    }
    return Response.json({ items: [item], nextCursor: 10 });
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  render(
    <QueryClientProvider client={client}>
      <TaskUndoPreview id={1} />
    </QueryClientProvider>
  );
  await screen.findByText("Morning");
  assert.equal(screen.queryByRole("button", { name: "Undo this Task" }), null);
  await screen.findByText(/cover cannot be restored/i);
  fireEvent.click(screen.getByRole("button", { name: "Next series" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByText(/Series edited since/);
  assert.ok(screen.getByRole("button", { name: "Undo this Task" }));
  fireEvent.click(screen.getByRole("button", { name: "Previous series" }));
  assert.ok(await screen.findByText("Morning"));
});
