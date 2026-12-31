import { expect, type Locator, type Page } from "@playwright/test";

/** Following's Watches view, chosen beside Inbox and All finds. */
export const watchesTab = (page: Page) =>
  page.getByRole("radio", { name: /^Watches/ });

export async function openWatches(page: Page) {
  await watchesTab(page).click();
  await expect(watchesTab(page)).toBeChecked();
}

/** Opens the add form, which floats below its button. */
export async function openAddWatch(page: Page) {
  await page.getByRole("button", { name: "Add watch", exact: true }).click();
  const form = page.getByRole("form", { name: "Add a watched search" });
  await expect(form).toBeVisible();
  return form;
}

export const watchMenu = (row: Page | Locator, name?: string) =>
  row.getByRole("button", {
    name: name ? `Actions for ${name}` : /^Actions for/,
    exact: !!name,
  });

export async function chooseWatchAction(
  page: Page,
  menu: Locator,
  action: "Open in Search" | "Edit watch" | "Remove watch"
) {
  await menu.click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

export const watchSwitch = (row: Locator) =>
  row.getByRole("switch", { name: /automatically$/ });
