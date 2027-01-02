import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "./render.tsx";
import { AuthProvider } from "../src/lib/AuthContext";

test("returning before answering still asks, and a failed save lets the user retry", async (t) => {
  let attempts = 0;
  globalThis.htoshoAuthPromise = Promise.resolve(
    Response.json({
      setupRequired: false,
      authenticated: true,
      username: "reader",
      doujinFeatures: "unanswered",
    })
  );
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/settings/doujin-features");
    assert.equal(init.body, JSON.stringify({ enabled: true }));
    if (++attempts === 1)
      return Response.json({ error: "Save failed" }, { status: 500 });
    return Response.json({ ok: true, doujinFeatures: "on" });
  });
  renderWithProviders(<AuthProvider>Library</AuthProvider>);
  const enable = await screen.findByRole("button", { name: "Turn on" });
  fireEvent.click(enable);
  assert.equal((await screen.findByRole("alert")).textContent, "Save failed");
  assert.equal(screen.queryByText("Library"), null);
  fireEvent.click(enable);
  await screen.findByText("Library");
  assert.equal(attempts, 2);
});
