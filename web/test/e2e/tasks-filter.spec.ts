import { test, expect } from "@playwright/test";
import { authenticate } from "./auth";
import { jobFixture } from "./fixtures";
import { row } from "./tasksPage";
test("Task type opens without moving results, and resets independently", async ({
  page,
}) => {
  await authenticate(page);
  await page.route("**/api/jobs", (r) =>
    r.fulfill({
      json: [
        jobFixture({ id: 42, type: "scan-new" }),
        jobFixture({ id: 43, type: "match-series" }),
      ],
    })
  );
  await page.goto("/jobs?filter=all");
  const first = row(page, 42);
  await expect(first).toBeVisible();
  const start = await first.boundingBox();
  const trigger = page.getByRole("button", { name: "Filter by task type" });
  await trigger.click();
  const select = page.getByRole("combobox", { name: "Task type" });
  await expect(select).toBeFocused();
  expect((await first.boundingBox())?.y).toBe(start?.y);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  const search = page.getByRole("searchbox");
  await search.fill("scan");
  await trigger.click();
  await select.selectOption("match-series");
  await expect(first).toHaveCount(0);
  await page.getByRole("button", { name: "Reset type" }).click();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(search).toHaveValue("scan");
  await expect(first).toBeVisible();
  await page.getByRole("button", { name: "Clear task search" }).click();
  await expect(search).toBeFocused();
  await expect(page).toHaveURL(/jobs\?filter=all$/);
});
test("Task width changes preserve rows, return to a single sheet and reset", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Desktop divider");
  await authenticate(page);
  await page.setViewportSize({ width: 1500, height: 850 });
  await page.route("**/api/jobs", (r) =>
    r.fulfill({ json: [jobFixture({ id: 42, type: "scan-new" })] })
  );
  await page.goto("/jobs?filter=all");
  await row(page, 42).locator("[data-task-open]").click();
  const details = page.getByRole("complementary", { name: "Task details" });
  const divider = page.getByRole("separator", { name: "Resize task details" });
  await expect(divider).toBeVisible();
  const width = async () =>
    Math.round((await details.boundingBox())?.width ?? 0);
  await expect.poll(width).toBe(440);
  const trigger = page.getByRole("button", { name: "Filter by task type" });
  await trigger.click();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(details).toBeVisible();
  const original = await row(page, 42).elementHandle();
  await divider.press("ArrowLeft");
  await expect.poll(width).toBeGreaterThan(440);
  const grip = await divider.boundingBox();
  if (!grip) throw new Error("Missing divider");
  await page.mouse.move(grip.x + grip.width / 2, grip.y + 60);
  await page.mouse.down();
  const keyboardWidth = await width();
  await page.mouse.move(grip.x - 40, grip.y + 60, { steps: 5 });
  await page.mouse.up();
  await expect.poll(width).toBeGreaterThan(keyboardWidth);
  const wider = await width();
  await page.setViewportSize({ width: 1279, height: 850 });
  await expect(details).toHaveCount(0);
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.setViewportSize({ width: 1500, height: 850 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(width).toBe(wider);
  await page.getByRole("button", { name: "Reset task details width" }).click();
  await expect.poll(width).toBe(440);
  expect(await original.evaluate((element) => element.isConnected)).toBe(true);
});
test("Task history confirmation ignores outside clicks and returns focus on Escape", async ({
  page,
}) => {
  await authenticate(page);
  await page.route("**/api/jobs", (r) =>
    r.fulfill({
      json: [jobFixture({ id: 42, type: "scan-new", status: "failed" })],
    })
  );
  await page.goto("/jobs?filter=failed");
  const clear = page.getByRole("button", { name: "Clear failed", exact: true });
  await clear.click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(clear).toBeFocused();
});

test("A short viewport retains an inline Task type selector with keyboard dismissal", async ({
  page,
}) => {
  await page.setViewportSize({ width: 560, height: 320 });
  await authenticate(page);
  await page.route("**/api/jobs", (route) =>
    route.fulfill({ json: [jobFixture({ id: 42, type: "scan-new" })] })
  );
  await page.goto("/jobs?filter=all");
  const trigger = page.getByRole("button", { name: "Filter by task type" });
  await trigger.click();
  const group = page.getByRole("group", { name: "Filter by task type" });
  await expect(group.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(group).toHaveCount(0);
  await expect(trigger).toBeFocused();
});
