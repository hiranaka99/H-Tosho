// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { AuthContext } from "../src/lib/appContexts";
import { SettingsDraftsProvider } from "../src/lib/SettingsDrafts";
import { Settings } from "../src/pages/Settings";

test("instructions in docs and server messages name real Settings tabs", () => {
  // Downloads is only visible with doujinshi features on.
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, gcTime: Infinity } },
  });
  const router = createMemoryRouter(
    [{ path: "/settings", element: <Settings /> }],
    { initialEntries: ["/settings?tab=notifications"] }
  );
  render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider
        value={{
          authenticated: true,
          setupRequired: false,
          username: "reader",
          doujinFeatures: "on",
          refresh: async () => {},
          logout: async () => {},
          setDoujinFeatures: async () => {},
        }}
      >
        <SettingsDraftsProvider>
          <RouterProvider router={router} />
        </SettingsDraftsProvider>
      </AuthContext.Provider>
    </QueryClientProvider>
  );
  const tabs = within(
    screen.getByRole("tablist", { name: "Settings sections" })
  );
  const root = path.resolve(import.meta.dirname, "../..");
  const files = [
    "README.md",
    "docs/guide.md",
    "PRODUCT.md",
    "docker-compose.example.yml",
    ...globSync("server/src/**/*.ts", { cwd: root }),
  ];
  // Kavita's own "User Settings → Manage Auth Keys" is a different menu.
  const instruction = /(?<!User )\bSettings\s*(?:→|->)\s*([\w-]+)/g;
  const unknown = [];
  for (const file of files) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const [route, name] of text.matchAll(instruction)) {
      if (!tabs.queryByRole("tab", { name })) {
        unknown.push(`${file}: ${route}`);
      }
    }
  }
  assert.deepEqual(unknown, []);
});
