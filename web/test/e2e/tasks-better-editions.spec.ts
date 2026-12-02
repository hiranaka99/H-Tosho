import { expect, test, type Page } from "@playwright/test";

// At 1280px and wider Task details is a non-modal side panel; below that it is a dialog.
const taskPanel = (page: Page) =>
  page
    .getByRole("dialog")
    .or(page.getByRole("complementary", { name: "Task details" }));
const row = (page: Page, id: number) =>
  page
    .locator("#jobs-panel article")
    .filter({ has: page.locator(`[data-task-open="${id}"]`) });

const search = {
  id: 410,
  type: "find-better-editions",
  payload: { seriesId: 42 },
  status: "completed",
  progressCurrent: 0,
  progressTotal: 0,
  result: {
    providers: [
      { source: "hitomi", artistsSearched: 3, limitReached: [] },
      {
        source: "nhentai",
        artistsSearched: 3,
        limitReached: ["Prolific Artist"],
      },
    ],
    newFinds: 2,
    missingMetadata: 1,
  },
  errorMessage: null,
  createdAt: "2026-12-02T08:00:00Z",
  startedAt: "2026-12-02T08:00:00Z",
  finishedAt: "2026-12-02T08:01:00Z",
  dismissedAt: null,
  context: { series: [{ id: 42, name: "Summer anthology" }] },
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: {
        date: "2026-12-02",
        generatedAt: "2026-12-02T00:00:00Z",
        mode: "popular",
        profile: { artists: [], tags: [], series: [], language: null },
        items: [],
        repeatedCount: 0,
        degradedReason: null,
        ownedKeys: [],
        dismissedKeys: [],
      },
    })
  );
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  await page.route("**/api/jobs", (route) => route.fulfill({ json: [search] }));
  await page.route("**/api/jobs/*", (route) =>
    route.fulfill({ json: { job: search, logs: [] } })
  );
});

test("a completed Better Edition Search is named and summarised on the Tasks page", async ({
  page,
}) => {
  await page.goto("/jobs");

  await expect(row(page, 410).getByText("Find better editions")).toBeVisible();
  await expect(row(page, 410).getByText("2 new finds")).toBeVisible();
  // Copies left out and artists cut short are information, not warnings.
  await expect(
    page.getByRole("tab", { name: /^Needs attention/ })
  ).toHaveAttribute("aria-selected", "false");

  await page
    .getByRole("button", {
      name: "View details for task #410: Summer anthology",
      exact: true,
    })
    .click();
  await expect(
    taskPanel(page).getByText(
      "Hitomi.la: 3 artists searched · nHentai: 3 artists searched · 2 new finds · 1 copy not searched for lack of title or artist metadata · nHentai has more than 100 results for Prolific Artist; only the first 100 were read.",
      { exact: true }
    )
  ).toBeVisible();
});

test("a Better Edition Search with failed queries and a stopped Doujin Provider needs attention; a clean one does not", async ({
  page,
}) => {
  const troubled = {
    ...search,
    id: 411,
    result: {
      providers: [
        { source: "hitomi", artistsSearched: 3, limitReached: [] },
        {
          source: "nhentai",
          artistsSearched: 1,
          limitReached: [],
          failed: 3,
          stopped: { reason: "3 queries in a row failed", artistsLeft: 2 },
        },
      ],
      newFinds: 1,
      missingMetadata: 0,
    },
    context: { series: [{ id: 43, name: "Winter anthology" }] },
  };
  await page.route("**/api/jobs", (route) =>
    route.fulfill({ json: [troubled, search] })
  );
  await page.route("**/api/jobs/*", (route) =>
    route.fulfill({
      json: {
        job: route.request().url().endsWith("/411") ? troubled : search,
        logs: [],
      },
    })
  );
  await page.goto("/jobs");

  // The Tasks page opens on what needs a decision: the search with warnings, not the clean one.
  await expect(
    page.getByRole("tab", { name: /^Needs attention/ })
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    row(page, 411).getByText("Completed with warnings")
  ).toBeVisible();
  await expect(row(page, 410)).toHaveCount(0);

  await page
    .getByRole("button", {
      name: "View details for task #411: Winter anthology",
      exact: true,
    })
    .click();
  await expect(
    taskPanel(page).getByText(
      "Hitomi.la: 3 artists searched · nHentai: 1 artist searched · 1 new find · nHentai: 3 queries failed and are left for the next search · nHentai stopped: 3 queries in a row failed; 2 artists left for the next search.",
      { exact: true }
    )
  ).toBeVisible();
});
