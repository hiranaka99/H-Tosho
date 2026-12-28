import { test, expect } from "@playwright/test";
import { authenticate } from "./auth";
import { mockKavita, requestsSettled } from "./libraryPage";
import { jobFixture, matchedRow, seriesRow } from "./fixtures";
import { holdChunk, saveData } from "./chunks";
const title = "Evening letters";
test.beforeEach(async ({ page }) => {
  await page.addInitScript(saveData);
  await authenticate(page);
  await mockKavita(page, [
    matchedRow({ id: 41, name: title, artists: ["K. Mori"] }),
    seriesRow({ id: 42, name: "Second title" }),
  ]);
  await page.goto("/libraries/7");
});
test("Cold cover and dropdown share actions, keyboard order and focus", async ({
  page,
  isMobile,
}) => {
  const trigger = page.getByRole("button", { name: "Actions for " + title });
  const cover = page.locator(
    '[data-library-motion-id="shelf:41"] [data-grid-cell]'
  );
  const items = page.getByRole("menuitem");
  const writes: string[] = [];
  page.on("request", (r) => {
    // Background status, recommendations and intent prefetch use requestRefresh (POST).
    const path = new URL(r.url()).pathname;
    if (
      r.method() === "POST" &&
      /^\/api\/(recommendations|kavita\/status|series\/41\/field-locks)$/.test(
        path
      )
    )
      return;
    if (r.method() !== "GET") writes.push(r.method() + " " + path);
  });
  if (isMobile) await cover.press("Shift+F10");
  else await cover.click({ button: "right" });
  await expect(items.first()).toBeFocused();
  const labels = await items.allTextContents();
  await page.keyboard.press("Escape");
  await expect(cover).toBeFocused();
  await trigger.press("ArrowUp");
  await expect(items.last()).toBeFocused();
  expect(await items.allTextContents()).toEqual(labels);
  await page.keyboard.press("ArrowDown");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.first()).toBeFocused();
  await page.keyboard.type("ed");
  await expect(
    page.getByRole("menuitem", { name: "Edit ComicInfo.xml" })
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await requestsSettled(page);
  expect(writes).toEqual([]);
});
test("Escape cancels a pending menu, and a fresh request can open it", async ({
  page,
}) => {
  const chunk = await holdChunk(page, "SeriesActionMenu");
  const trigger = page.getByRole("button", { name: "Actions for " + title });
  try {
    await trigger.click();
    await expect.poll(chunk.requests).toBe(1);
    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
  } finally {
    chunk.release();
  }
  await page.getByRole("button", { name: "Actions for Second title" }).click();
  await expect(
    page.getByRole("menu", { name: "Actions for Second title" })
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Unmatch series" })
  ).toHaveCount(0);
});
test("Both delete choices cancel without a write", async ({ page }) => {
  const trigger = page.getByRole("button", { name: "Actions for " + title });
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/jobs"))
      writes.push(r.url());
  });
  await page.route("**/api/cbz/series/41/deletion", (r) =>
    r.fulfill({
      json: {
        dir: "/books",
        reason: null,
        own: 1,
        sideFiles: 0,
        unlisted: 0,
        wholeFolder: true,
      },
    })
  );
  await page.route("**/api/cbz/series/41/deletable-archives", (r) =>
    r.fulfill({
      json: {
        dir: "/books",
        reason: null,
        files: [{ path: "/books/a.cbz", name: "a.cbz" }],
        onlyFile: true,
        unlisted: 0,
      },
    })
  );
  for (const name of ["Delete files", "Delete one file"]) {
    await trigger.click();
    await page.getByRole("menuitem", { name }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Cancel" })
      .click();
    await expect(trigger).toBeFocused();
  }
  expect(writes).toEqual([]);
});
test("A missing menu chunk offers reload", async ({ page }) => {
  await page.route("**/assets/SeriesActionMenu-*.js", (r) => r.abort());
  await page.getByRole("button", { name: "Actions for " + title }).click();
  await expect(
    page.getByRole("dialog", { name: "H-Tosho was updated" })
  ).toBeVisible();
});

test("Touch context and selection keep native behavior", async ({ page }) => {
  const cover = page.locator("[data-grid-cell]").first();
  const dispatch = (kind: string) =>
    cover.evaluate(
      (node, pointerType) =>
        node.dispatchEvent(
          new PointerEvent("contextmenu", {
            pointerType,
            bubbles: true,
            cancelable: true,
          })
        ),
      kind
    );
  expect(await dispatch("touch")).toBe(true);
  await page.getByRole("button", { name: "Select to merge" }).click();
  expect(await dispatch("mouse")).toBe(true);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Actions for/ })).toHaveCount(
    0
  );
});
test("Review queue has the same keyboard menu and releases it on navigation", async ({
  page,
}) => {
  const name = title.repeat(8);
  await page.route("**/api/series/needs-review", (r) =>
    r.fulfill({ json: [matchedRow({ id: 41, name })] })
  );
  await page.goto("/libraries/review");
  await page.locator("[data-grid-cell]").first().press("Shift+F10");
  await expect(
    page.getByRole("menu", { name: "Actions for " + name })
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Unmatch series" })
  ).toBeEnabled();
  await page.goBack();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Actions for " + title, exact: true })
  ).toBeVisible();
});

test("Losing the open menu's series on a shelf refresh focuses a surviving cover", async ({
  page,
}) => {
  await page.clock.install();
  const rows = [
    seriesRow({ id: 41, name: title }),
    seriesRow({ id: 42, name: "Second title" }),
  ];
  await mockKavita(page, rows);
  await page.route("**/api/jobs", (route) =>
    route.fulfill({
      json: [
        jobFixture({
          id: 810,
          type: "scan-new",
          status: "running",
          payload: { libraryId: 7 },
        }),
      ],
    })
  );
  await page.reload();
  await page.getByRole("button", { name: "Actions for " + title }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  rows.shift();
  await page.clock.fastForward(16000);
  await expect(
    page.getByRole("button", { name: "Actions for " + title })
  ).toHaveCount(0);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.locator("[data-grid-cell]")).toBeFocused();
});
