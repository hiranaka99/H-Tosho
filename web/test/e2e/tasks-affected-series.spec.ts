import { expect, test, type Page } from "@playwright/test";
import { jobFixture, recommendationSet } from "./fixtures";

// At 1280px and wider Task details is a non-modal side panel; below that it is a dialog.
const taskPanel = (page: Page) =>
  page
    .getByRole("dialog")
    .or(page.getByRole("complementary", { name: "Task details" }));

/** A library match that affected 1234 series but recorded only a sample of 50. */
const sampled = jobFixture({
  id: 520,
  type: "match-library",
  payload: { libraryId: 7 },
  status: "completed",
  progressCurrent: 1234,
  progressTotal: 1234,
  result: { processed: 1234, matched: 1200, suggested: 34, failed: 0 },
  startedAt: "2026-12-02T08:00:00Z",
  finishedAt: "2026-12-02T09:00:00Z",
  context: {
    series: Array.from({ length: 50 }, (_, index) => ({
      id: index + 1,
      name: `Library title ${index + 1}`,
    })),
    seriesCount: 1234,
    libraryId: 7,
    libraryName: "Doujinshi",
  },
});

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await page.route("**/api/jobs", (route) =>
    route.fulfill({ json: [sampled] })
  );
  await page.route("**/api/jobs/*", (route) =>
    route.fulfill({ json: { job: sampled, logs: [] } })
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
});

test("a Task with a sampled series list shows its full count beside the sample", async ({
  page,
}) => {
  await page.goto("/jobs");
  const open = page.getByRole("button", {
    name: "View details for task #520: Doujinshi · 1234 series",
    exact: true,
  });
  await open.click();
  const panel = taskPanel(page);
  const affected = panel.getByText("Affected series (1234)", { exact: true });
  await expect(affected).toBeVisible();
  await expect(panel.getByText("Preview undo")).toHaveCount(0);
  await affected.click();
  await expect(
    panel.getByText("Showing 50 of 1234 affected series.", { exact: true })
  ).toBeVisible();
  await expect(panel.getByText("Library title 50")).toBeVisible();
});

test("a matching Task says how many series have matches to review", async ({
  page,
}) => {
  await page.goto("/jobs?job=520");
  await expect(
    taskPanel(page).getByText(/34 with matches to review on Home/)
  ).toBeVisible();
  await expect(
    page.getByText("1200 matched · 34 to review on Home")
  ).toBeVisible();
});

test("preview undo checks series on demand and shows protected fields and skipped edits", async ({
  page,
}) => {
  let requests = 0;
  await page.route("**/api/jobs/520", (route) =>
    route.fulfill({
      json: { job: { ...sampled, canPreviewUndo: true }, logs: [] },
    })
  );
  await page.route("**/api/jobs/520/undo-preview?*", (route) => {
    requests++;
    const item = {
      seriesId: 51,
      name: "Paper Moon",
      operationId: "one",
      review: "review-one",
      matchAction: "Restore the previous AniList match (42).",
      archiveCount: 0,
      skipReason: null,
      fields: [
        {
          field: "summary",
          before: { present: true, value: "A moon made of paper" },
          protected: false,
          reason: null,
        },
        {
          field: "genres",
          before: { present: true, value: [] },
          protected: true,
          reason: null,
        },
      ],
      covers: [],
      unavailableCovers: 1,
      coverProtected: false,
    };
    return route.fulfill({
      json: {
        items: [
          item,
          {
            ...item,
            seriesId: 52,
            operationId: "two",
            review: null,
            name: "Sky",
            skipReason: "Series edited since this Task.",
            fields: [],
          },
        ],
        nextCursor: null,
      },
    });
  });
  await page.goto("/jobs?job=520");
  const panel = taskPanel(page);
  const preview = panel.getByText("Preview undo");
  await expect(preview).toBeVisible();
  expect(requests).toBe(0);
  await preview.click();
  await expect(panel.getByText("A moon made of paper")).toBeVisible();
  await expect(
    panel.getByText("Restore the previous AniList match (42).")
  ).toBeVisible();
  await expect(panel.getByText(/stays unless you unlock/)).toBeVisible();
  await expect(panel.getByText(/Skipped · Series edited/)).toBeVisible();
  await expect(panel.getByText(/cover cannot be restored/)).toBeVisible();
  await page.route("**/api/jobs/520/undo", (route) =>
    route.fulfill({ status: 202, json: { id: 521 } })
  );
  await page.route("**/api/jobs/521", (route) =>
    route.fulfill({
      json: {
        job: {
          ...sampled,
          id: 521,
          type: "undo-task",
          payload: { sourceJobId: 520 },
          result: { restored: 1, skipped: 1, failed: 0, items: [] },
        },
        logs: [],
      },
    })
  );
  await panel.getByRole("checkbox", { name: /unlock genres/i }).check();
  const posted = page.waitForRequest("**/api/jobs/520/undo");
  await panel.getByRole("button", { name: "Undo this Task" }).click();
  expect((await posted).postDataJSON()).toEqual({
    reviews: [
      { seriesId: 51, review: "review-one", unlock: ["genres"] },
      { seriesId: 52, review: null, unlock: [] },
    ],
    acceptCoverConversion: false,
  });
  await expect(page).toHaveURL(/job=521/);
  await expect(
    taskPanel(page).getByText(/1 restored · 1 skipped · 0 failed/)
  ).toBeVisible();
});
