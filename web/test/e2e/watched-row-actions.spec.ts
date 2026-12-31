import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import type { WatchedSearch } from "../../../server/src/contracts/following";
import { authenticate } from "./auth";
import { expectNoSidewaysScroll } from "./overflow";
import { openWatches, watchMenu, watchSwitch } from "./watchesView";

test.describe.configure({ mode: "serial" });

let watchId: number | undefined;

async function currentWatch(page: Page): Promise<WatchedSearch> {
  const response = await page.request.get(`/api/watched-searches/${watchId}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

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
    const watch = await currentWatch(page);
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
  const edit = page.getByRole("menuitem", { name: "Edit watch", exact: true });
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
  await editor.getByRole("button", { name: "Save watch", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect
    .poll(async () => (await currentWatch(page)).displayName)
    .toBe("Row actions");
  await expect(menu).toBeFocused();
  await expect(menu).toHaveAccessibleName("Actions for Row actions");

  const interval = row.getByRole("combobox", { name: /^Check interval for/ });
  if (isMobile) await expect(interval).toBeHidden();
  else {
    await expect(row.getByText("Not checked yet")).toBeVisible();
    await interval.selectOption("60");
    await expect(interval).toHaveValue("60");
    await expect
      .poll(async () => (await currentWatch(page)).intervalMinutes)
      .toBe(60);
    await interval.selectOption("");
    await expect
      .poll(async () => (await currentWatch(page)).intervalMinutes)
      .toBeNull();
  }

  const active = watchSwitch(row);
  await expect(active).toBeChecked();
  await active.focus();
  await active.press("Enter");
  await expect(active).not.toBeChecked();
  await expect(active).toBeFocused();
  await expect(row.getByText(/Paused/).filter({ visible: true })).toBeVisible();
  await expect
    .poll(async () => (await currentWatch(page)).pausedAt)
    .not.toBeNull();
  await active.click();
  await expect(active).toBeChecked();
  await expect.poll(async () => (await currentWatch(page)).pausedAt).toBeNull();
  await expectNoSidewaysScroll(page.locator("html"));
});
