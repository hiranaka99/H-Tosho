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
