import { expect, type Page } from "@playwright/test";

const shell = (page: Page) => ({
  toggle: page.getByRole("button", { name: "Open navigation", exact: true }),
  menu: page.getByRole("navigation", { name: "Primary navigation" }),
});

/** Open the drawer at phone width; wider layouts always show the menu. */
export async function openNavigation(page: Page): Promise<void> {
  const { toggle, menu } = shell(page);
  // isVisible() does not wait: right after a reload the shell may not have
  // rendered yet, which would read a mobile layout as desktop.
  await expect(toggle.or(menu).filter({ visible: true }).first()).toBeVisible();
  if (await toggle.isVisible()) await toggle.click();
}

/**
 * Follow a Primary navigation link, through the drawer at phone width, without
 * reloading the app. Set `blocked` when the page is expected to refuse to leave.
 */
export async function navigate(
  page: Page,
  name: string,
  blocked = false
): Promise<void> {
  const { toggle, menu } = shell(page);
  const link = menu.getByRole("link", { name, exact: true });
  // Wait for the shell first, as in openNavigation.
  await expect(toggle.or(link).filter({ visible: true }).first()).toBeVisible();
  const mobile = await toggle.isVisible();
  let target: string | null = null;
  const follow = async (timeout?: number) => {
    // Read once the drawer is open: while closed it hides its links.
    target = await link.getAttribute("href", { timeout });
    await link.click({ timeout });
  };
  if (mobile)
    // A page that replaces its own URL, as Libraries does once it has loaded,
    // closes a drawer that was opened just before; open it again then.
    await expect(async () => {
      if (await toggle.isVisible()) await toggle.click({ timeout: 2_000 });
      await follow(2_000);
    }).toPass();
  else await follow();
  if (blocked) return;
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === target ||
      (target === "/libraries" && url.pathname.startsWith("/libraries/"))
  );
  // Wait for the drawer to close before the next navigation.
  if (mobile) await expect(toggle).toBeVisible();
}
