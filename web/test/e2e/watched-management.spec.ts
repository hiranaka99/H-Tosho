import { expect, type Page, type Route } from "@playwright/test";
import { test } from "./webApp";
import type { WatchedSearch } from "../../../server/src/contracts/following";
import { authenticate } from "./auth";
import { expectNoSidewaysScroll } from "./overflow";
import { openWatches, watchMenu, watchSwitch } from "./watchesView";

async function watchById(page: Page, id: number): Promise<WatchedSearch> {
  const response = await page.request.get(`/api/watched-searches/${id}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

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

function countListingReads(page: Page) {
  const reads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "GET" && pathname === "/api/watched-searches")
      reads.push(pathname);
  });
  return reads;
}

// ---------------------------------------------------------------------------
// Optimistic watch pause/resume, rollback, and bulk actions
// ---------------------------------------------------------------------------

test.describe.serial("watched optimistic updates", () => {
  let watchIds: number[] = [];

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
    await openWatches(page);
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
        method === "PATCH" &&
        pathname === `/api/watched-searches/${watchIds[0]}`
    );
    await watchSwitch(first).click();
    await held.started();
    await expect(watchSwitch(first)).not.toBeChecked();
    await expect(first).toContainText("Paused");
    const otherPause = watchSwitch(second);
    await expect(otherPause).toBeEnabled();
    await otherPause.click();
    await expect(watchSwitch(second)).not.toBeChecked();
    await held.release();
    await expect
      .poll(async () => (await watchById(page, watchIds[0])).pausedAt)
      .not.toBeNull();
    await expect
      .poll(async () => (await watchById(page, watchIds[1])).pausedAt)
      .not.toBeNull();
    await watchSwitch(first).click();
    await expect(watchSwitch(first)).toBeChecked();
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
    await watchSwitch(row).click();
    await held.started();
    await expect(row).toContainText("Paused");
    await held.fail(500, "Pause unavailable");
    await expect(row.getByRole("alert")).toContainText("Pause unavailable");
    await expect(watchSwitch(row)).toBeChecked();
    await expect(row).not.toContainText("Paused");
  });

  test("selected watches pause, resume and leave together", async ({
    page,
  }) => {
    const project = test.info().project.name;
    const filter = page.getByRole("searchbox", { name: "Filter watches" });
    await filter.fill(`optimistic-`);
    const rows = page.locator("[data-watched-search-id]");
    await expect(rows).toHaveCount(2);
    await page.getByRole("checkbox", { name: "Select all watches" }).check();
    const bulk = page.getByRole("group", { name: "Selected watches" });
    await expect(bulk.getByRole("status")).toHaveText("2 selected");
    await bulk.getByRole("button", { name: "Pause", exact: true }).click();
    for (const id of watchIds)
      await expect
        .poll(async () => (await watchById(page, id)).pausedAt)
        .not.toBeNull();
    await bulk.getByRole("button", { name: "Resume", exact: true }).click();
    for (const id of watchIds)
      await expect
        .poll(async () => (await watchById(page, id)).pausedAt)
        .toBeNull();

    await filter.fill(`optimistic-first-${project}`);
    await expect(bulk.getByRole("status")).toHaveText("1 selected");
    await filter.fill("optimistic-");
    await expect(bulk.getByRole("status")).toHaveText("2 selected");

    await page.route(`**/api/watched-searches/${watchIds[1]}`, (route) =>
      route.request().method() === "DELETE"
        ? route.fulfill({ status: 500, json: { error: "Removal unavailable" } })
        : route.fallback()
    );
    await bulk.getByRole("button", { name: "Remove", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("Remove 2 watched searches?");
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(dialog).toHaveAccessibleName("Remove watched search?");
    await expect(dialog).toContainText(`artist:optimistic-second-${project}`);
    await expect(rows).toHaveCount(1);
    await page.unroute(`**/api/watched-searches/${watchIds[1]}`);
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(rows).toHaveCount(0);
    await expect(
      page.getByText("No matching watches", { exact: true })
    ).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Row actions via keyboard and touch
// ---------------------------------------------------------------------------

test.describe.serial("watched row actions", () => {
  let watchId: number | undefined;

  test.beforeEach(async ({ page }, testInfo) => {
    watchId = undefined;
    await authenticate(page);
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: "Home", exact: true })
    ).toBeVisible();
    const added = await page.request.post("/api/watched-searches", {
      data: {
        source: "hitomi",
        query: `artist:row-actions-${testInfo.project.name}`,
      },
    });
    expect(added.ok()).toBeTruthy();
    watchId = ((await added.json()) as WatchedSearch).id;
    await page.goto("/downloader?tab=watched");
    await openWatches(page);
    await expect(
      page.locator(`[data-watched-search-id="${watchId}"]`)
    ).toBeVisible();
  });

  test.afterEach(async ({ page }) => {
    if (watchId !== undefined) {
      const watch = await watchById(page, watchId);
      expect(
        (
          await page.request.delete(`/api/watched-searches/${watch.id}`, {
            data: { expectedRevision: watch.revision },
          })
        ).ok()
      ).toBeTruthy();
    }
  });

  test("Edit, interval and Pause work by keyboard and touch and keep focus", async ({
    page,
    isMobile,
  }) => {
    const row = page.locator(`[data-watched-search-id="${watchId}"]`);
    const menu = watchMenu(row);
    const edit = page.getByRole("menuitem", {
      name: "Edit watch",
      exact: true,
    });
    if (isMobile) {
      await menu.tap();
      await edit.tap();
    } else {
      await menu.focus();
      await menu.press("Enter");
      await page.keyboard.press("ArrowDown");
      await expect(edit).toBeFocused();
      await page.keyboard.press("Enter");
    }
    const editor = row.getByRole("form");
    const name = editor.getByLabel("Watch name", { exact: true });
    await expect(name).toBeFocused();
    await name.fill("Row actions");
    await editor
      .getByRole("button", { name: "Save watch", exact: true })
      .click();
    await expect(editor).toHaveCount(0);
    await expect
      .poll(async () => (await watchById(page, watchId!)).displayName)
      .toBe("Row actions");
    await expect(menu).toBeFocused();
    await expect(menu).toHaveAccessibleName("Actions for Row actions");

    const interval = row.getByRole("combobox", {
      name: /^Check interval for/,
    });
    if (isMobile) await expect(interval).toBeHidden();
    else {
      await expect(row.getByText("Not checked yet")).toBeVisible();
      await interval.selectOption("60");
      await expect(interval).toHaveValue("60");
      await expect
        .poll(async () => (await watchById(page, watchId!)).intervalMinutes)
        .toBe(60);
      await interval.selectOption("");
      await expect
        .poll(async () => (await watchById(page, watchId!)).intervalMinutes)
        .toBeNull();
    }

    const active = watchSwitch(row);
    await expect(active).toBeChecked();
    await active.focus();
    await active.press("Enter");
    await expect(active).not.toBeChecked();
    await expect(active).toBeFocused();
    await expect(
      row.getByText(/Paused/).filter({ visible: true })
    ).toBeVisible();
    await expect
      .poll(async () => (await watchById(page, watchId!)).pausedAt)
      .not.toBeNull();
    await active.click();
    await expect(active).toBeChecked();
    await expect
      .poll(async () => (await watchById(page, watchId!)).pausedAt)
      .toBeNull();
    await expectNoSidewaysScroll(page.locator("html"));
  });
});

// ---------------------------------------------------------------------------
// Long watch list picker
// ---------------------------------------------------------------------------

test("Long watch lists search locally, preserve duplicate names and commit one selection", async ({
  page,
}) => {
  await authenticate(page);
  const reads: string[] = [];
  await page.route("**/api/watched-searches/feed?*", (route) => {
    reads.push(route.request().url());
    return route.fulfill({
      json: {
        items: [],
        total: 0,
        inboxCount: 0,
        historyCount: 0,
        watches: Array.from({ length: 12 }, (_, i) => ({
          id: i + 1,
          source: "hitomi",
          watchLabel: i < 2 ? "Twin" : "Watch " + i,
          query: "artist:" + i,
          removed: i === 1,
        })),
      },
    });
  });
  await page.goto("/downloader?tab=watched");
  const picker = page.getByRole("combobox", {
    name: "Filter discoveries by watch",
  });
  await picker.click();
  const search = page
    .getByRole("dialog", { name: "Choose watch" })
    .getByRole("combobox");
  const before = reads.length;
  await search.fill("Twin");
  await expect(page.getByRole("option", { name: /Twin/ })).toHaveCount(2);
  expect(reads).toHaveLength(before);
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(picker).toContainText("removed watch");
  await expect
    .poll(() => reads.some((url) => url.includes("searchId=2")))
    .toBe(true);
  await picker.click();
  await search.fill("Hitomi");
  await search.press("Escape");
  await expect(picker).toContainText("removed watch");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(picker).toHaveText("All watches");
});
