import type { Page } from "@playwright/test";

/** Page helpers shared by the Tasks browser tests. */

/** Task details: a non-modal side panel at 1280px and wider, a dialog below that. */
export const taskPanel = (page: Page) =>
  page
    .getByRole("dialog")
    .or(page.getByRole("complementary", { name: "Task details" }));

export const tasksList = (page: Page) => page.locator("#jobs-panel");

export const row = (page: Page, id: number) =>
  tasksList(page)
    .locator("article")
    .filter({ has: page.locator(`[data-task-open="${id}"]`) });

export const openTask = (page: Page, id: number, target: string) =>
  page.getByRole("button", {
    name: `View details for task #${id}: ${target}`,
    exact: true,
  });

/** The sidebar sits in the navigation drawer on narrow screens; read it in place. */
export const sidebarAttention = (page: Page) =>
  page.locator('nav[aria-label="Activity shortcuts"] button', {
    hasText: "Needs attention",
  });

/** The ids of the Tasks on screen, in order. */
export const listedIds = (page: Page) =>
  tasksList(page)
    .locator("[data-task-open]")
    .evaluateAll((buttons) =>
      buttons.map((button) => Number(button.getAttribute("data-task-open")))
    );
