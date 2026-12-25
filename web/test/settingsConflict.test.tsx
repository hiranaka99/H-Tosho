import "./dom.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { AuthContext } from "../src/lib/appContexts";
import { SettingsDraftsProvider } from "../src/lib/SettingsDrafts";
import { Settings } from "../src/pages/Settings";

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "X-H-Tosho-Api": "1" } });

/**
 * Opens a Settings tab whose record is already at revision 2 on the server
 * while the page still shows revision 1. Returns the bodies saved to `path`.
 */
function openStale(
  t: TestContext,
  options: {
    tab: string;
    path: string;
    replies: (revision: number) => Record<string, unknown>;
    saved: unknown;
  }
) {
  const bodies: unknown[] = [];
  let revision = 1;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const route = new URL(url, "http://localhost").pathname;
      if (init?.method === "PUT" && route === options.path) {
        assert.ok(typeof init.body === "string");
        bodies.push(JSON.parse(init.body));
        revision = 2;
        return bodies.length > 1
          ? json(options.saved)
          : json({ error: "changed" }, 409);
      }
      const reply = options.replies(revision)[route];
      return reply ? json(reply) : json({ error: "not used here" }, 404);
    }
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const router = createMemoryRouter(
    [{ path: "/settings", element: <Settings /> }],
    { initialEntries: [`/settings?tab=${options.tab}`] }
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
  return bodies;
}

const save = () =>
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

const webhookField = () =>
  screen.findByDisplayValue<HTMLInputElement>(/api\/webhooks/);

const notifications = (webhookUrl: string, revision: number) => ({
  discord: { enabled: true, webhookUrl },
  revision,
  destinationIdentity: "",
});

test("notifications changed in another tab save on the second try", async (t) => {
  const mine = "https://discord.com/api/webhooks/1/mine";
  const bodies = openStale(t, {
    tab: "notifications",
    path: "/api/settings/notifications",
    replies: (revision) => ({
      "/api/settings": {
        notifications: notifications(
          `https://discord.com/api/webhooks/1/saved-${revision}`,
          revision
        ),
      },
    }),
    saved: { ok: true, notifications: notifications(mine, 3) },
  });
  fireEvent.change(await webhookField(), { target: { value: mine } });
  save();
  await screen.findAllByText(/Changed in another tab/);
  assert.equal((await webhookField()).value, mine);
  save();
  await screen.findByText(/saved/i, { selector: "[role=status] p" });
  assert.partialDeepStrictEqual(bodies, [
    { expectedRevision: 1 },
    { expectedRevision: 2 },
  ]);
});

test("an E-Hentai account changed in another tab saves on the second try", async (t) => {
  const access = { state: "untested", testedAt: null };
  const account = (revision: number, site = "e-hentai") => ({
    site,
    revision,
    configured: true,
    hasIgneous: false,
    sessionError: null,
    eHentai: access,
    exHentai: access,
  });
  const bodies = openStale(t, {
    tab: "sources",
    path: "/api/settings/ehentai",
    replies: (revision) => ({ "/api/settings/ehentai": account(revision) }),
    saved: account(3, "exhentai"),
  });
  fireEvent.change(await screen.findByLabelText(/Member ID/), {
    target: { value: "123" },
  });
  fireEvent.change(screen.getByLabelText(/Pass hash/), {
    target: { value: "abc" },
  });
  save();
  await screen.findAllByText(/Changed in another tab/);
  save();
  await screen.findByText(/saved/i, { selector: "[role=status] p" });
  const session = { ipb_member_id: "123", ipb_pass_hash: "abc" };
  assert.partialDeepStrictEqual(bodies, [
    { expectedRevision: 1, session },
    { expectedRevision: 2, session },
  ]);
});
