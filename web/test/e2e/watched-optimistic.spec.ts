import { expect, type Page, type Route } from "@playwright/test";
import { test } from "./webApp";
import type { WatchedSearch } from "../../../server/src/contracts/following";
import { authenticate } from "./auth";

test.describe.configure({ mode: "serial" });

// Watch edits show at once, before their request settles, and
// write the server's answer into the cache instead of refetching the lists.

let watchIds: number[] = [];

/** Holds matching requests until released, so the UI can be read mid-flight. */
async function holdRequests(
  page: Page,
  match: (method: string, pathname: string) => boolean
) {
  const held: Route[] = [];
  let release = false;
  await page.route(
    (url) => url.pathname.startsWith("/api/watched-search"),
    async (route) => {
      const request = route.request();
      if (!match(request.method(), new URL(request.url()).pathname)) {
        await route.fallback();
        return;
      }
      if (release) {
        await route.fallback();
        return;
      }
      held.push(route);
    }
  );
  return {
    started: () => expect.poll(() => held.length).toBeGreaterThan(0),
    release: async () => {
      release = true;
      await Promise.all(held.splice(0).map((route) => route.fallback()));
    },
    fail: async (status: number, error: string) => {
      release = true;
      await Promise.all(
        held
          .splice(0)
          .map((route) => route.fulfill({ status, json: { error } }))
      );
    },
  };
}

/** Counts the watch listing GETs, which an edit should not need. */
function countListingReads(page: Page) {
  const reads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "GET" && pathname === "/api/watched-searches")
      reads.push(pathname);
  });
  return reads;
}

async function watchById(page: Page, id: number): Promise<WatchedSearch> {
  const response = await page.request.get(`/api/watched-searches/${id}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

test.beforeEach(async ({ page }, testInfo) => {
  watchIds = [];
  const project = testInfo.project.name;
  await authenticate(page);
  for (const query of ["first", "second"]) {
    const response = await page.request.post("/api/watched-searches", {
      data: {
        source: "hitomi",
        query: `artist:optimistic-${query}-${project}`,
      },
    });
    expect(response.ok()).toBeTruthy();
    watchIds.push(((await response.json()) as WatchedSearch).id);
  }
  await page.goto("/downloader?tab=watched");
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  for (const id of watchIds)
    await expect(
      page.locator(`[data-watched-search-id="${id}"]`)
    ).toBeVisible();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  for (const id of watchIds) {
    const response = await page.request.get(`/api/watched-searches/${id}`);
    if (!response.ok()) continue;
    const watch = (await response.json()) as WatchedSearch;
    await page.request.delete(`/api/watched-searches/${id}`, {
      data: { expectedRevision: watch.revision },
    });
  }
});

test("pausing and resuming a watch shows at once and leaves other watches usable", async ({
  page,
}) => {
  const [first, second] = watchIds.map((id) =>
    page.locator(`[data-watched-search-id="${id}"]`)
  );
  const reads = countListingReads(page);
  const held = await holdRequests(
    page,
    (method, pathname) =>
      method === "PATCH" && pathname === `/api/watched-searches/${watchIds[0]}`
  );
  await first.getByRole("button", { name: /^Pause watch/ }).click();
  await held.started();
  // Paused before the server answers.
  await expect(
    first.getByRole("button", { name: /^Resume watch/ })
  ).toHaveAttribute("aria-pressed", "true");
  await expect(first).toContainText("Paused");
  await expect(first).toContainText("Not checked while paused");
  // Another watch can be paused while the first request is in flight.
  const otherPause = second.getByRole("button", { name: /^Pause watch/ });
  await expect(otherPause).toBeEnabled();
  await otherPause.click();
  await expect(
    second.getByRole("button", { name: /^Resume watch/ })
  ).toHaveAttribute("aria-pressed", "true");
  await held.release();
  await expect
    .poll(async () => (await watchById(page, watchIds[0])).pausedAt)
    .not.toBeNull();
  await expect
    .poll(async () => (await watchById(page, watchIds[1])).pausedAt)
    .not.toBeNull();
  // The saved watch is written into the cache: a resume right away uses its new revision.
  await first.getByRole("button", { name: /^Resume watch/ }).click();
  await expect(
    first.getByRole("button", { name: /^Pause watch/ })
  ).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(async () => (await watchById(page, watchIds[0])).pausedAt)
    .toBeNull();
  await expect(first.getByRole("alert")).toHaveCount(0);
  expect(reads).toEqual([]);
});

test("a failed edit rolls back to the saved state and says why", async ({
  page,
}) => {
  const row = page.locator(`[data-watched-search-id="${watchIds[0]}"]`);

  const held = await holdRequests(
    page,
    (method, pathname) => method !== "GET" && pathname.includes("/api/")
  );
  await row.getByRole("button", { name: /^Pause watch/ }).click();
  await held.started();
  await expect(row).toContainText("Paused");
  await held.fail(500, "Pause unavailable");
  await expect(row.getByRole("alert")).toContainText("Pause unavailable");
  await expect(
    row.getByRole("button", { name: /^Pause watch/ })
  ).toHaveAttribute("aria-pressed", "false");
  await expect(row).not.toContainText("Paused");
});
