import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent } from "@testing-library/react";
import TaskUndoPreview from "../src/components/TaskUndoPreview";

const { serve } = mockPageApi();

test("a failed page can be retried without losing the previous page", async () => {
  const item = {
    seriesId: 10,
    name: "Morning",
    operationId: "a",
    review: "review-one",
    skipReason: null,
    fields: [],
    keptCovers: 1,
    archiveCount: 0,
  };
  let failed = false;
  serve("GET /api/jobs/1/undo-preview", ({ url }) => {
    if (url.searchParams.get("after") === "10") {
      if (!failed) {
        failed = true;
        return Response.json({ error: "Offline" }, { status: 503 });
      }
      return {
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
      };
    }
    return { items: [item], nextCursor: 10 };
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
  await screen.findByText(/cover this Task set stays/i);
  fireEvent.click(screen.getByRole("button", { name: "Next series" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByText(/Series edited since/);
  assert.ok(screen.getByRole("button", { name: "Undo this Task" }));
  fireEvent.click(screen.getByRole("button", { name: "Previous series" }));
  assert.ok(await screen.findByText("Morning"));
});
